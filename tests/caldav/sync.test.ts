import { DOMParser } from '@xmldom/xmldom';
import * as obsidian from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CalDavCalendar, calendarUrl } from '../../src/caldav/calendarApi';
import type { CalDavResource } from '../../src/caldav/calendarApi';
import { readEvent, writeEvent } from '../../src/caldav/event';
import { syncCalDav } from '../../src/caldav/syncEngine';
import type { CalDavMapping } from '../../src/caldav/syncEngine';
import type { ConflictStrategy } from '../../src/gcal/types';
import type { ScheduledBlock } from '../../src/types';
import { formatDate } from '../../src/utils/weekUtils';

const week = '2026-12-14';
const nextWeek = '2026-12-21';
const collection = 'https://cloud.example.com/nextcloud/remote.php/dav/calendars/me/personal/';
const calendar = new CalDavCalendar(calendarUrl(collection), 'me', 'app-password');
const local: ScheduledBlock = {
	id: 'local', source: 'task', taskId: 'note.md:1', title: 'Plan, review; repeat',
	weekStart: week, dayIndex: 0, startHour: 9, startMinute: 30, duration: 45, color: '#abc',
};

let resources: Map<string, CalDavResource>;
let blocks: ScheduledBlock[];
let mappings: CalDavMapping[];
let omitted: Set<string>;
let etag = 0;

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const response = (status: number, text = '', headers = {}) => ({
	status, text, headers, json: null, arrayBuffer: new ArrayBuffer(0),
});

function remoteEvent(href: string, data: string): CalDavResource {
	const resource = { href, data, etag: `"${++etag}"` };
	resources.set(href, resource);
	return resource;
}

function sync(strategy: ConflictStrategy = 'ask', selectedWeek = week, selectedCalendar = calendar) {
	return syncCalDav({
		calendar: selectedCalendar, conflictStrategy: strategy, eventColor: '#4285F4',
		getBlocks: () => blocks, setBlocks: value => { blocks = value; }, mappings,
	}, selectedWeek);
}

beforeEach(() => {
	resources = new Map();
	blocks = [];
	mappings = [];
	omitted = new Set();
	vi.stubGlobal('DOMParser', DOMParser);
	vi.spyOn(obsidian, 'requestUrl').mockImplementation(async (params) => {
		if (typeof params === 'string') throw new Error('Expected request options');
		const { url, method, body, headers } = params;
		const current = resources.get(url);
		if (method === 'REPORT') {
			const start = String(body).match(/start="(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z"/);
			const queryWeek = formatDate(new Date(`${start?.[1]}-${start?.[2]}-${start?.[3]}T${start?.[4]}:${start?.[5]}:${start?.[6]}Z`));
			const entries = [...resources.values()].filter(event => event.href.startsWith(url) &&
				!omitted.has(event.href) && readEvent(event.data).fields?.weekStart === queryWeek)
				.map(event => `<d:response><d:href>${xml(new URL(event.href).pathname)}</d:href>
					<d:propstat><d:status>HTTP/1.1 200 OK</d:status><d:prop>
					<d:getetag>${event.etag}</d:getetag><c:calendar-data>${xml(event.data)}</c:calendar-data>
					</d:prop></d:propstat></d:response>`).join('');
			return response(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${entries}</d:multistatus>`);
		}
		if (method === 'GET') {
			return current ? response(200, current.data, { ETag: current.etag }) : response(404);
		}
		if (method === 'PUT' && typeof body === 'string') {
			const permitted = current ? headers?.['If-Match'] === current.etag : headers?.['If-None-Match'] === '*';
			if (!permitted) return response(412);
			const saved = remoteEvent(url, body);
			return response(current ? 204 : 201, '', { ETag: saved.etag });
		}
		if (method === 'DELETE' && current && headers?.['If-Match'] === current.etag) {
			resources.delete(url);
			return response(204);
		}
		return response(412);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('CalDAV two-way sync', () => {
	it('pushes a task, pulls changes and an event moved out of the week, then reflects remote deletion', async () => {
		blocks = [{ ...local }];
		expect(await sync()).toMatchObject({ created: 1, errors: [] });
		expect(obsidian.requestUrl).toHaveBeenCalledWith(expect.objectContaining({
			method: 'REPORT', headers: { Depth: '1', Authorization: 'Basic bWU6YXBwLXBhc3N3b3Jk' },
			body: expect.stringContaining('<c:time-range start='),
		}));
		const { href, uid } = mappings[0]!;
		expect(readEvent(resources.get(href)!.data).fields).toMatchObject({
			title: local.title, startHour: 9, startMinute: 30, duration: 45,
		});
		expect(await sync()).toMatchObject({ created: 0, updated: 0, errors: [] });

		remoteEvent(href, writeEvent({ ...local, title: 'Updated in Nextcloud', weekStart: nextWeek }, uid));
		omitted.add(href);
		expect(await sync()).toMatchObject({ updated: 1, errors: [] });
		expect(blocks).toMatchObject([{ title: 'Updated in Nextcloud', weekStart: nextWeek, taskId: local.taskId }]);

		resources.delete(href);
		expect(await sync('ask', nextWeek)).toMatchObject({ deleted: 1, errors: [] });
		expect(blocks).toHaveLength(0);
		expect((await sync('ask', nextWeek)).created).toBe(0);
	});

	it('imports a remote event and pushes local rescheduling and deletion with ETags', async () => {
		const href = collection + 'remote.ics';
		const original = writeEvent({ ...local, title: 'Meeting' }, 'remote')
			.replace('SUMMARY:Meeting', 'SUMMARY:Meeting\r\nDESCRIPTION:Keep this');
		remoteEvent(href, original);
		expect(await sync()).toMatchObject({ created: 1, errors: [] });
		expect(blocks).toMatchObject([{ source: 'caldav', title: 'Meeting' }]);
		blocks[0]!.startHour = 11;
		expect(await sync()).toMatchObject({ updated: 1, errors: [] });
		expect(resources.get(href)!.data).toContain('DESCRIPTION:Keep this');
		expect(readEvent(resources.get(href)!.data).fields?.startHour).toBe(11);

		blocks = [];
		const otherCalendar = new CalDavCalendar(calendarUrl(collection.replace('personal/', 'work/')), 'me', 'test');
		expect((await sync('ask', week, otherCalendar)).deleted).toBe(0);
		expect((await sync('ask', nextWeek)).deleted).toBe(0);
		expect(resources.has(href)).toBe(true);
		expect(await sync()).toMatchObject({ deleted: 1, errors: [] });
		expect(resources.has(href)).toBe(false);
	});

	it('reclaims a completed create after losing its mapping and skips simultaneous changes', async () => {
		blocks = [{ ...local }];
		await sync();
		const link = mappings.pop()!;
		omitted.add(link.href);
		expect(await sync()).toMatchObject({ created: 1, errors: [] });
		omitted.clear();
		expect(resources.size).toBe(1);
		remoteEvent(link.href, writeEvent({ ...local, title: 'Nextcloud edit' }, link.uid));
		blocks[0]!.title = 'Obsidian edit';
		expect(await sync()).toMatchObject({ conflicts: [local.title], updated: 0, errors: [] });
		expect(blocks[0]!.title).toBe('Obsidian edit');
		expect(await sync('remote-wins')).toMatchObject({ updated: 1, conflicts: [], errors: [] });
		expect(blocks[0]!.title).toBe('Nextcloud edit');
	});

	it('keeps a server edit that arrives between the report and a conditional update', async () => {
		blocks = [{ ...local }];
		await sync();
		const { href, uid } = mappings[0]!;
		blocks[0]!.title = 'Obsidian edit';
		const request = vi.mocked(obsidian.requestUrl).getMockImplementation()!;
		vi.mocked(obsidian.requestUrl).mockImplementation(async params => {
			if (typeof params !== 'string' && params.method === 'PUT') {
				remoteEvent(href, writeEvent({ ...local, title: 'New server edit' }, uid));
			}
			return request(params);
		});
		expect(await sync('local-wins')).toMatchObject({
			updated: 0, errors: [expect.stringContaining('changed on the server')],
		});
		expect(readEvent(resources.get(href)!.data).fields?.title).toBe('New server edit');
		expect(blocks[0]!.title).toBe('Obsidian edit');
	});

	it('rejects report entries outside the configured collection without writing', async () => {
		blocks = [{ ...local }];
		vi.mocked(obsidian.requestUrl).mockResolvedValueOnce(response(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
			<d:response><d:href>https://another.example/remote.ics</d:href><d:propstat>
			<d:status>HTTP/1.1 200 OK</d:status><d:prop><d:getetag>"etag"</d:getetag>
			<c:calendar-data>event</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`));
		expect(await sync()).toMatchObject({ created: 0, errors: [expect.stringContaining('outside')] });
		expect(obsidian.requestUrl).toHaveBeenCalledTimes(1);
	});
});
