import { Notice, Plugin } from 'obsidian';
import {
	createCalendarFeedId,
	DEFAULT_SETTINGS,
	TimeBlockSettings,
	TimeBlockSettingTab,
} from './settings';
import type { EventMapping } from './gcal/types';
import type { OAuthTokens } from './gcal/types';
import type { CalendarApiCallbacks } from './gcal/calendarApi';
import { runSync } from './gcal/syncEngine';
import { CalDavCalendar, calendarKey, calendarUrl } from './caldav/calendarApi';
import { syncCalDav } from './caldav/syncEngine';
import type { CalDavMapping } from './caldav/syncEngine';
import { ScheduledBlock } from './types';
import { TIME_BLOCK_VIEW_TYPE, TimeBlockView } from './views/TimeBlockView';
import { DAY_VIEW_TYPE, DayView } from './views/DayView';

/** Shape of the unified data.json persisted by this plugin. */
interface PersistedData {
	version: number;
	settings: Partial<TimeBlockSettings>;
	blocks: ScheduledBlock[];
	/** Mappings between local blocks and Google Calendar events. */
	eventMappings?: EventMapping[];
	calDavMappings?: CalDavMapping[];
}

export default class TimeBlockPlugin extends Plugin {
	settings: TimeBlockSettings = { ...DEFAULT_SETTINGS };
	blocks: ScheduledBlock[] = [];
	/** Persisted mappings linking blocks ↔ Google Calendar events. */
	eventMappings: EventMapping[] = [];
	private calDavMappings: CalDavMapping[] = [];
	/** Guard to prevent concurrent sync operations. */
	private syncing = false;
	private pendingSave: Promise<void> = Promise.resolve();
	/** Reference to the settings tab so the protocol handler can complete
	 *  an in-progress PKCE flow started from that pane. */
	private settingTab: TimeBlockSettingTab | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		// Register the weekly time-block view
		this.registerView(
			TIME_BLOCK_VIEW_TYPE,
			(leaf) => new TimeBlockView(leaf, this)
		);

		// Register the single-day sidebar view
		this.registerView(
			DAY_VIEW_TYPE,
			(leaf) => new DayView(leaf, this)
		);

		// Ribbon button
		this.addRibbonIcon('calendar-days', 'Open time blocks', () => {
			void this.activateView();
		});

		// Commands
		this.addCommand({
			id: 'open',
			name: 'Open weekly time-block view',
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: 'open-day-view',
			name: 'Open day view in sidebar',
			callback: () => void this.activateDayView(),
		});

		this.addCommand({
			id: 'refresh',
			name: 'Refresh time-block view',
			callback: () => {
				const views = this.app.workspace
					.getLeavesOfType(TIME_BLOCK_VIEW_TYPE)
					.map((l) => l.view)
					.filter((v): v is TimeBlockView => v instanceof TimeBlockView);
				views.forEach((v) => { void v.refresh(); });
			},
		});

		this.addCommand({
			id: 'sync-calendar',
			name: 'Sync calendar events',
			callback: () => {
				const views = this.app.workspace
					.getLeavesOfType(TIME_BLOCK_VIEW_TYPE)
					.map((l) => l.view)
					.filter((v): v is TimeBlockView => v instanceof TimeBlockView);
				views.forEach((v) => { void v.triggerSync(); });
			},
		});

		// Settings tab
		this.settingTab = new TimeBlockSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		// "Open in Obsidian" bonus fast-path for the OAuth redirect page
		// (docs/oauth-redirect.html): a best-effort convenience, NOT a
		// Google-facing redirect_uri. Google only ever redirects to the
		// real https://…/oauth-redirect.html page; that static page then
		// offers this obsidian:// deep link as an extra button. If
		// Obsidian isn't running/registered as a handler the OS simply
		// won't deliver it — the manual copy/paste flow on that page
		// remains the fully-functional primary path regardless.
		this.registerObsidianProtocolHandler('gcal-callback', (params) => {
			const code = params.code;
			const state = typeof params.state === 'string' ? params.state : null;
			if (!code) {
				new Notice('Time blocks: authorization link was missing a code.');
				return;
			}
			if (!this.settingTab) {
				this.settingTab = new TimeBlockSettingTab(this.app, this);
				this.addSettingTab(this.settingTab);
			}
			void this.settingTab.completePendingAuthorization(code, state);
		});
	}

	onunload(): void {
		// No cleanup needed; Obsidian removes views when the plugin is disabled.
	}

	/** Opens (or focuses) the time-block view in a new tab. */
	async activateView(): Promise<void> {
		const { workspace } = this.app;

		let leaf = workspace.getLeavesOfType(TIME_BLOCK_VIEW_TYPE)[0];
		if (!leaf) {
			leaf = workspace.getLeaf('tab');
			await leaf.setViewState({ type: TIME_BLOCK_VIEW_TYPE, active: true });
		}
		void workspace.revealLeaf(leaf);
	}

	/** Opens (or focuses) the single-day view in the right sidebar. */
	async activateDayView(): Promise<void> {
		const { workspace } = this.app;

		let leaf = workspace.getLeavesOfType(DAY_VIEW_TYPE)[0];
		if (!leaf) {
			leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf('split');
			await leaf.setViewState({ type: DAY_VIEW_TYPE, active: true });
		}
		void workspace.revealLeaf(leaf);
	}

	// ── Two-way sync ──────────────────────────────────────────────────────────

	/**
	 * Builds the CalendarApiCallbacks object needed by the API client and sync
	 * engine, wiring token storage through the plugin's settings.
	 */
	buildApiCallbacks(): CalendarApiCallbacks {
		return {
			getTokens: () => this.settings.oauthTokens,
			saveTokens: async (tokens: OAuthTokens) => {
				this.settings.oauthTokens = tokens;
				await this.saveSettings();
			},
			clientId: this.settings.oauthClientId,
			clientSecret: this.settings.oauthClientSecret,
		};
	}

	buildCalDavCalendar(): CalDavCalendar {
		const { calDavUrl, calDavUsername, calDavSecretId } = this.settings;
		const password = calDavSecretId ? this.app.secretStorage.getSecret(calDavSecretId) : null;
		return new CalDavCalendar(calendarUrl(calDavUrl), calDavUsername, password ?? '');
	}

	canSyncCalendar(): boolean {
		const settings = this.settings;
		if (!settings.enableTwoWaySync) return false;
		if (settings.syncProvider === 'google') return !!settings.oauthTokens;
		return !!(settings.calDavUrl && settings.calDavUsername && settings.calDavSecretId &&
			this.app.secretStorage.getSecret(settings.calDavSecretId));
	}

	getVisibleBlocks(): ScheduledBlock[] {
		const { syncProvider, calDavUrl, calDavUsername } = this.settings;
		let key: string | undefined;
		if (syncProvider === 'caldav' && calDavUrl) {
			try {
				key = calendarKey(calendarUrl(calDavUrl), calDavUsername);
			} catch {
				// The calendar URL may be incomplete while settings are edited.
			}
		}
		const importedIds = new Set(this.calDavMappings
			.filter(mapping => mapping.calendarKey === key).map(mapping => mapping.block.id));
		return this.blocks.filter(block => block.source !== 'caldav' || importedIds.has(block.id));
	}

	/**
	 * Runs a two-way sync for the given week.
	 * Called from the view when the user triggers a sync.
	 */
	async syncWeek(weekStart: string): Promise<void> {
		if (!this.settings.enableTwoWaySync) return;
		if (this.settings.syncProvider === 'google' && !this.settings.oauthTokens) {
			new Notice('Time blocks: sign in to your calendar account first.');
			return;
		}
		if (this.syncing) {
			new Notice('Time blocks: sync already in progress.');
			return;
		}

		this.syncing = true;
		try {
			const store = {
				conflictStrategy: this.settings.conflictStrategy,
				getBlocks: () => this.blocks,
				setBlocks: (blocks: ScheduledBlock[]) => { this.blocks = blocks; },
			};
			const isCalDav = this.settings.syncProvider === 'caldav';
			const result = isCalDav
				? await syncCalDav({
					...store,
					calendar: this.buildCalDavCalendar(),
					eventColor: this.settings.gcalEventColor,
					mappings: this.calDavMappings,
				}, weekStart)
				: await runSync({
					...store,
					api: this.buildApiCallbacks(),
					targetCalendarId: this.settings.syncCalendarId,
					getMappings: () => this.eventMappings,
					saveMappings: async (mappings) => {
						this.eventMappings = mappings;
						await this.saveBlocks();
					},
				}, weekStart);
			if (isCalDav) {
				await this.saveBlocks();
				for (const leaf of this.app.workspace.getLeavesOfType(DAY_VIEW_TYPE)) {
					if (leaf.view instanceof DayView) leaf.view.renderBlocks();
				}
			}

			// Summarize
			const parts: string[] = [];
			if (result.created > 0) parts.push(`${result.created} created`);
			if (result.updated > 0) parts.push(`${result.updated} updated`);
			if (result.deleted > 0) parts.push(`${result.deleted} deleted`);
			if (result.conflicts.length > 0)
				parts.push(`${result.conflicts.length} conflicts`);
			if (result.errors.length > 0)
				parts.push(`${result.errors.length} errors`);

			const summary = parts.length > 0
				? `Sync complete: ${parts.join(', ')}.`
				: 'Sync complete: no changes.';
			new Notice(`Time blocks: ${summary}`);

			if (result.errors.length > 0) {
				if (isCalDav) new Notice(`Time blocks: ${result.errors[0]}`);
				console.error('[Time Blocks] Sync errors:', result.errors);
			}
			if (isCalDav && result.conflicts.length > 0) {
				const titles = result.conflicts.filter(conflict => typeof conflict === 'string');
				new Notice(`Time blocks skipped these conflicting events.\n${titles.slice(0, 3).join('\n')}`);
				console.warn('[Time Blocks] CalDAV conflicts:', titles);
			}
		} catch (error) {
			new Notice(`Time blocks: ${String(error)}`);
		} finally {
			this.syncing = false;
		}
	}

	// ── Persistence ────────────────────────────────────────────────────────────

	/**
	 * Loads settings AND blocks from the shared data.json file.
	 * Must be called once from onload() before any view opens.
	 */
	async loadSettings(): Promise<void> {
		const raw = (await this.loadData() ?? {}) as Partial<PersistedData>;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, raw.settings ?? {});
		this.blocks = raw.blocks ?? [];
		this.eventMappings = raw.eventMappings ?? [];
		this.calDavMappings = raw.calDavMappings ?? [];

		if (!Array.isArray(this.settings.calendarFeeds)) {
			this.settings.calendarFeeds = [];
		}

		interface LegacySettings extends Partial<TimeBlockSettings> {
			googleCalendarIcsUrl?: string;
		}
		const legacyUrl = (raw.settings as LegacySettings)?.googleCalendarIcsUrl;
		if (legacyUrl && this.settings.calendarFeeds.length === 0) {
			this.settings.calendarFeeds = [
				{ id: createCalendarFeedId(), url: legacyUrl },
			];
			await this.saveSettings();
		}
	}

	/** Saves only the settings portion (blocks are preserved). */
	async saveSettings(): Promise<void> {
		await this.saveState();
	}

	/** Saves only the blocks portion (settings are preserved). */
	async saveBlocks(): Promise<void> {
		await this.saveState();
	}

	private saveState(): Promise<void> {
		const save = this.pendingSave.then(() => this.saveData(this.buildPayload()));
		this.pendingSave = save.catch(() => {});
		return save;
	}

	private buildPayload(): PersistedData {
		return {
			version: 1,
			settings: this.settings,
			blocks: this.blocks,
			eventMappings: this.eventMappings,
			calDavMappings: this.calDavMappings,
		};
	}
}
