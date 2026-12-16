import type { ScheduledBlock } from '../types';
import type { ConflictStrategy, SyncResult } from '../gcal/types';
import { addWeeks } from '../utils/weekUtils';
import { CalDavPreconditionError } from './calendarApi';
import type { CalDavCalendar, CalDavResource } from './calendarApi';
import { readEvent, sameFields, writeEvent } from './event';

export interface CalDavMapping {
	calendarKey: string;
	href: string;
	uid: string;
	/** The block as last reconciled, including task linkage for restoring a deletion. */
	block: ScheduledBlock;
	etag?: string;
}

interface SyncDeps {
	calendar: CalDavCalendar;
	conflictStrategy: ConflictStrategy;
	eventColor: string;
	getBlocks: () => ScheduledBlock[];
	setBlocks: (blocks: ScheduledBlock[]) => void;
	mappings: CalDavMapping[];
}

type CalDavSyncResult = Omit<SyncResult, 'conflicts'> & { conflicts: string[] };

export async function syncCalDav(deps: SyncDeps, week: string): Promise<CalDavSyncResult> {
	const { calendar, mappings } = deps;
	const result: CalDavSyncResult = { created: 0, updated: 0, deleted: 0, conflicts: [], errors: [] };
	const start = new Date(`${week}T00:00:00`);
	let resources: CalDavResource[];
	try {
		resources = await calendar.list(start, addWeeks(start, 1));
	} catch (error) {
		result.errors.push(String(error));
		return result;
	}

	const remote = new Map(resources.map(resource => [resource.href, resource]));
	const currentMappings = mappings.filter(mapping => mapping.calendarKey === calendar.key);
	const linkedBlockIds = new Set(currentMappings.map(mapping => mapping.block.id));
	const linkedHrefs = new Set(currentMappings.map(mapping => mapping.href));
	const blocksById = new Map(deps.getBlocks().map(block => [block.id, block]));

	for (const mapping of currentMappings) {
		const id = mapping.block.id;
		const fromReport = remote.get(mapping.href);
		if (!fromReport && mapping.block.weekStart !== week && blocksById.get(id)?.weekStart !== week) continue;
		try {
			// A resource omitted from the week may have been moved to another week.
			const resource = fromReport ?? await calendar.get(mapping.href);
			const block = deps.getBlocks().find(candidate => candidate.id === id);
			await reconcile(deps, mapping, block, resource, result);
		} catch (error) {
			result.errors.push(`${mapping.block.title}: ${String(error)}`);
		}
	}

	for (const [id, initial] of blocksById) {
		if (initial.weekStart !== week || linkedBlockIds.has(id) ||
			initial.source === 'gcal' || initial.source === 'caldav') continue;
		const block = deps.getBlocks().find(candidate => candidate.id === id);
		if (!block || block.weekStart !== week) continue;

		// Use a stable resource URL so a retry cannot create a duplicate.
		const uid = 'time-blocks-' + Array.from(new TextEncoder().encode(id),
			byte => byte.toString(16).padStart(2, '0')).join('');
		const href = calendar.newEventUrl(uid);
		linkedHrefs.add(href);
		const snapshot = { ...block };
		try {
			const etag = await createEvent(calendar, snapshot, href, uid, remote.get(href));
			mappings.push({ calendarKey: calendar.key, href, uid, block: snapshot, etag });
			result.created++;
		} catch (error) {
			result.errors.push(`${block.title}: ${String(error)}`);
		}
	}

	for (const resource of remote.values()) {
		if (linkedHrefs.has(resource.href)) continue;
		try {
			const event = readEvent(resource.data);
			if (event.fields?.weekStart !== week) continue;
			const block: ScheduledBlock = {
				...event.fields,
				id: `caldav:${calendar.key}:${resource.href}`,
				color: deps.eventColor,
				source: 'caldav',
			};
			setBlock(deps, block.id, block);
			mappings.push({
				calendarKey: calendar.key, href: resource.href, uid: event.uid,
				block: { ...block }, etag: resource.etag,
			});
			result.created++;
		} catch (error) {
			result.errors.push(String(error));
		}
	}
	return result;
}

async function reconcile(
	deps: SyncDeps, mapping: CalDavMapping, block: ScheduledBlock | undefined,
	resource: CalDavResource | null, result: CalDavSyncResult,
): Promise<void> {
	const event = resource ? readEvent(resource.data) : undefined;
	if (event && event.uid !== mapping.uid) {
		throw new Error('The event at the saved CalDAV URL has a different UID.');
	}
	if (event && !event.fields && !event.cancelled) {
		throw new Error('The linked CalDAV event is no longer a supported timed event.');
	}

	const base = mapping.block;
	const fields = event?.fields;
	if (!block && !fields) {
		deps.mappings.splice(deps.mappings.indexOf(mapping), 1);
		result.deleted++;
		return;
	}
	if (block && fields && sameFields(block, fields)) {
		mapping.block = { ...block };
		mapping.etag = resource?.etag;
		return;
	}

	const localChanged = !block || !sameFields(block, base);
	const remoteChanged = !fields || !sameFields(fields, base) ||
		(!block && !!mapping.etag && resource?.etag !== mapping.etag);
	if (localChanged && remoteChanged && deps.conflictStrategy === 'ask') {
		result.conflicts.push(base.title);
		return;
	}

	if (localChanged && (!remoteChanged || deps.conflictStrategy === 'local-wins')) {
		if (block) {
			const snapshot = { ...block };
			mapping.etag = await deps.calendar.put(mapping.href,
				writeEvent(snapshot, mapping.uid, event), resource?.etag);
			mapping.block = snapshot;
			result.updated++;
		} else if (resource) {
			await deps.calendar.delete(resource);
			deps.mappings.splice(deps.mappings.indexOf(mapping), 1);
			result.deleted++;
		}
		return;
	}

	if (fields) {
		const updated = { ...(block ?? base), ...fields };
		setBlock(deps, base.id, updated);
		mapping.block = { ...updated };
		mapping.etag = resource?.etag;
		result.updated++;
	} else {
		setBlock(deps, base.id);
		deps.mappings.splice(deps.mappings.indexOf(mapping), 1);
		result.deleted++;
	}
}

async function createEvent(
	calendar: CalDavCalendar, block: ScheduledBlock, href: string, uid: string,
	listed?: CalDavResource,
): Promise<string | undefined> {
	let existing = listed;
	if (!existing) {
		try {
			return await calendar.put(href, writeEvent(block, uid));
		} catch (error) {
			if (!(error instanceof CalDavPreconditionError)) throw error;
			existing = await calendar.get(href) ?? undefined;
			if (!existing) throw error;
		}
	}
	const event = readEvent(existing.data);
	if (event.uid !== uid || !event.fields || !sameFields(block, event.fields)) {
		throw new Error('A different CalDAV event already occupies this block’s URL.');
	}
	return existing.etag;
}

function setBlock(deps: SyncDeps, id: string, value?: ScheduledBlock): void {
	const blocks = deps.getBlocks();
	const index = blocks.findIndex(block => block.id === id);
	if (index === -1 && value) deps.setBlocks([...blocks, value]);
	if (index !== -1) {
		const updated = [...blocks];
		updated.splice(index, 1, ...(value ? [value] : []));
		deps.setBlocks(updated);
	}
}
