import { requestUrl } from 'obsidian';

const DAV = 'DAV:';
const CALDAV = 'urn:ietf:params:xml:ns:caldav';

export interface CalDavResource {
	href: string;
	etag: string;
	data: string;
}

export function calendarUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error('Enter the full HTTPS CalDAV URL for the calendar.');
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
		throw new Error('Use an HTTPS calendar URL without credentials, a query or a fragment.');
	}
	url.pathname = normalizePath(url.pathname);
	if (!url.pathname.endsWith('/')) url.pathname += '/';
	return url;
}

export function calendarKey(url: URL, username: string): string {
	return JSON.stringify([url.href, username]);
}

export class CalDavCalendar {
	readonly key: string;
	private readonly authorization: string;

	constructor(private readonly url: URL, username: string, password: string) {
		if (!username || username.includes(':') || !password) {
			throw new Error('Set a valid CalDAV username and app password in settings.');
		}
		this.key = calendarKey(url, username);
		const bytes = new TextEncoder().encode(`${username}:${password}`);
		this.authorization = `Basic ${btoa(String.fromCharCode(...bytes))}`;
	}

	async list(start: Date, end: Date): Promise<CalDavResource[]> {
		const format = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
		const response = await this.request(this.url.href, 'REPORT', { Depth: '1' }, 'application/xml; charset=utf-8',
			`<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="${CALDAV}">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${format(start)}" end="${format(end)}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`);
		if (response.status !== 207) throw new Error('Expected a CalDAV calendar collection.');

		const root = new DOMParser().parseFromString(response.text, 'application/xml').documentElement;
		if (root.namespaceURI !== DAV || root.localName !== 'multistatus') {
			throw new Error('Invalid CalDAV calendar response.');
		}
		const resources: CalDavResource[] = [];
		for (const entry of children(root, DAV, 'response')) {
			const href = children(entry, DAV, 'href')[0]?.textContent?.trim();
			if (!href) throw new Error('CalDAV response is missing an event URL.');
			let etag: string | undefined;
			let data: string | undefined;
			for (const propstat of children(entry, DAV, 'propstat')) {
				const status = children(propstat, DAV, 'status')[0]?.textContent ?? '';
				const prop = children(propstat, DAV, 'prop')[0];
				if (!prop || !/^HTTP\/\S+ 200(?:\s|$)/.test(status.trim())) continue;
				etag ??= children(prop, DAV, 'getetag')[0]?.textContent?.trim();
				data ??= children(prop, CALDAV, 'calendar-data')[0]?.textContent ?? undefined;
			}
			if (!etag || !isStrongEtag(etag) || !data) {
				throw new Error('CalDAV calendar response is missing event data or a strong ETag.');
			}
			resources.push({ href: this.eventUrl(href), etag, data });
		}
		return resources;
	}

	newEventUrl(uid: string): string {
		return this.eventUrl(`${encodeURIComponent(uid)}.ics`);
	}

	async get(href: string): Promise<CalDavResource | null> {
		href = this.eventUrl(href);
		const response = await this.request(href, 'GET', { Accept: 'text/calendar' });
		if (response.status === 404 || response.status === 410) return null;
		const etag = findEtag(response.headers);
		if (response.status !== 200 || !etag || !response.text) {
			throw new Error('CalDAV event response is missing event data or an ETag.');
		}
		return { href, etag, data: response.text };
	}

	async put(href: string, data: string, etag?: string): Promise<string | undefined> {
		const condition: Record<string, string> = etag ? { 'If-Match': etag } : { 'If-None-Match': '*' };
		const response = await this.request(this.eventUrl(href), 'PUT', condition, 'text/calendar; charset=utf-8', data);
		if (response.status === 412) throw new CalDavPreconditionError();
		if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
			throw new Error(`Unexpected CalDAV PUT response (HTTP ${response.status}).`);
		}
		return findEtag(response.headers);
	}

	async delete(resource: CalDavResource): Promise<void> {
		const response = await this.request(this.eventUrl(resource.href), 'DELETE', { 'If-Match': resource.etag });
		if (response.status === 412) throw new CalDavPreconditionError();
		if (![200, 204, 404, 410].includes(response.status)) {
			throw new Error(`Unexpected CalDAV DELETE response (HTTP ${response.status}).`);
		}
	}

	private eventUrl(href: string): string {
		const url = new URL(href, this.url);
		url.pathname = normalizePath(url.pathname);
		const name = url.pathname.slice(this.url.pathname.length);
		if (url.origin !== this.url.origin || url.username || url.password || url.search || url.hash ||
			!url.pathname.startsWith(this.url.pathname) || !name || /[/\\]/.test(decodeURIComponent(name))) {
			throw new Error('CalDAV event URL is outside the selected calendar.');
		}
		return url.href;
	}

	private async request(
		url: string, method: string, headers: Record<string, string>, contentType?: string, body?: string,
	) {
		let response;
		try {
			response = await requestUrl({
				url, method, headers: { ...headers, Authorization: this.authorization },
				contentType, body, throw: false,
			});
		} catch {
			throw new Error('Could not reach the CalDAV server. Check its URL and connection.');
		}
		const { status } = response;
		if (status >= 200 && status < 300) return response;
		if (status === 401 || status === 403) {
			throw new Error('CalDAV access denied. Check the username, app password and calendar permissions.');
		}
		if (status === 412 && (method === 'PUT' || method === 'DELETE')) return response;
		if ((status === 404 || status === 410) && (method === 'GET' || method === 'DELETE')) return response;
		throw new Error(`CalDAV ${method} failed (HTTP ${status}).`);
	}
}

export class CalDavPreconditionError extends Error {
	constructor() {
		super('The CalDAV event changed on the server. Sync again to reconcile it.');
	}
}

function children(parent: Element, namespace: string, name: string): Element[] {
	return Array.from(parent.children).filter((node) => node.namespaceURI === namespace && node.localName === name);
}

function findEtag(headers: Record<string, string>): string | undefined {
	const etag = Object.entries(headers).find(([name]) => name.toLowerCase() === 'etag')?.[1].trim();
	return etag && isStrongEtag(etag) ? etag : undefined;
}

function isStrongEtag(etag: string): boolean {
	return /^"[^"\r\n]*"$/.test(etag);
}

function normalizePath(path: string): string {
	return path.split('/').map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/');
}
