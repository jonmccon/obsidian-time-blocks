import ICAL from 'ical.js';
import { blockToISOEnd, blockToISOStart } from '../gcal/conflictResolver';
import type { ScheduledBlock } from '../types';
import { formatDate, getWeekStart } from '../utils/weekUtils';

export type EventFields = Pick<ScheduledBlock,
	'title' | 'weekStart' | 'dayIndex' | 'startHour' | 'startMinute' | 'duration'>;

export interface CalendarEvent {
	uid: string;
	fields: EventFields | null;
	cancelled: boolean;
	calendar: ICAL.Component;
	component: ICAL.Component;
}

export function readEvent(data: string): CalendarEvent {
	const parsed: unknown = ICAL.parse(data);
	if (!Array.isArray(parsed) || parsed[0] !== 'vcalendar') {
		throw new Error('The server returned an invalid iCalendar resource.');
	}
	const calendar = new ICAL.Component(parsed);
	const components = calendar.getAllSubcomponents('vevent');
	const component = components[0];
	const uid = component?.getFirstPropertyValue('uid');
	if (calendar.name !== 'vcalendar' || !component || typeof uid !== 'string' || !uid) {
		throw new Error('The server returned an invalid iCalendar event.');
	}

	const event = new ICAL.Event(component);
	const singleOccurrence = components.length === 1 && !event.isRecurring() &&
		!event.isRecurrenceException() && !component.hasProperty('exdate') &&
		!component.hasProperty('exrule') && !event.startDate.isDate;
	const cancelled = singleOccurrence && component.getFirstPropertyValue('status') === 'CANCELLED';
	let fields: EventFields | null = null;
	if (singleOccurrence && !cancelled) {
		const start = eventDate(event.startDate, component.getFirstProperty('dtstart'));
		const end = eventDate(event.endDate, component.getFirstProperty('dtend') ??
			component.getFirstProperty('dtstart'));
		const duration = Math.round((wallClock(end) - wallClock(start)) / 60_000);
		if (duration > 0) {
			fields = {
				title: event.summary || '(No title)',
				weekStart: formatDate(getWeekStart(start)),
				dayIndex: (start.getDay() + 6) % 7,
				startHour: start.getHours(),
				startMinute: start.getMinutes(),
				duration,
			};
		}
	}
	return { uid, fields, cancelled, calendar, component };
}

function eventDate(time: ICAL.Time, prop: ICAL.Property | null): Date {
	if (prop?.getParameter('tzid') && time.zone === ICAL.Timezone.localTimezone) {
		throw new Error('The iCalendar event uses a time zone without a calendar definition.');
	}
	return time.toJSDate();
}

function wallClock(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(),
		date.getHours(), date.getMinutes(), date.getSeconds());
}

export function sameFields(a: EventFields, b: EventFields): boolean {
	return a.title === b.title && sameTime(a, b);
}

function sameTime(a: EventFields, b: EventFields): boolean {
	return a.weekStart === b.weekStart && a.dayIndex === b.dayIndex &&
		a.startHour === b.startHour && a.startMinute === b.startMinute && a.duration === b.duration;
}

export function writeEvent(block: ScheduledBlock, uid: string, existing?: CalendarEvent): string {
	const calendar = existing?.calendar ?? new ICAL.Component('vcalendar');
	const event = existing?.component ?? new ICAL.Component('vevent');
	if (!existing) {
		calendar.addPropertyWithValue('version', '2.0');
		calendar.addPropertyWithValue('prodid', '-//Obsidian Time Blocks//CalDAV//EN');
		calendar.addSubcomponent(event);
		event.addPropertyWithValue('uid', uid);
	}
	if (!existing?.fields || existing.fields.title !== block.title) {
		event.updatePropertyWithValue('summary', block.title);
	}
	if (!existing?.fields || !sameTime(existing.fields, block)) {
		// Replace the properties to also clear stale TZID or VALUE parameters.
		event.removeAllProperties('dtstart');
		event.removeAllProperties('dtend');
		event.removeAllProperties('duration');
		event.addPropertyWithValue('dtstart', ICAL.Time.fromJSDate(new Date(blockToISOStart(block)), true));
		event.addPropertyWithValue('dtend', ICAL.Time.fromJSDate(new Date(blockToISOEnd(block)), true));
	}
	if (existing?.cancelled) event.removeAllProperties('status');
	const now = ICAL.Time.fromJSDate(new Date(), true);
	event.updatePropertyWithValue('dtstamp', now);
	event.updatePropertyWithValue('last-modified', now);
	return `${calendar.toString()}\r\n`;
}
