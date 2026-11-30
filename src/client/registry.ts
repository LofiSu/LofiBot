import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Store } from '../store/index.ts';
import { validDesktopConversationId } from '../cli/desktop-history.ts';
import { projectConversationTurns } from './conversations.ts';
export interface RegistryDevice {
    id: string;
    status: string;
    engines: string[];
    toolScopes?: string[];
}
export interface BotProfileInput {
    name: string;
    purpose: string;
    device: string;
    engine: string;
    avatar?: string;
    avatarBody?: string | null;
    toolScope?: string;
}
interface RecordBase {
    id: string;
    version: 1;
    order: number;
    sourceId?: string;
    legacyKeys?: string[];
}
interface Execution {
    enabled: boolean;
    validation: string;
    device: string;
    deviceId: string | null;
    engine: string;
    toolScope: string;
}
interface Profile extends RecordBase {
    conversationId?: string;
    name: string;
    purpose: string;
    createdAt: string;
    avatar: string;
    avatarBody: string | null;
    avatarSeed: number | null;
    execution: Execution;
    approvalGranted: boolean;
}
interface Device extends RecordBase {
    label: string;
    alias: string;
    enabled: boolean;
}
interface Team extends RecordBase {
    name: string;
}
interface Member extends RecordBase {
    teamId: string;
    botId: string;
    position: number;
}
interface Dispatch extends RecordBase {
    teamId: string;
    prompt: string;
    createdAt: string | null;
    executable: boolean;
    requestId?: string;
}
interface Cancellation extends RecordBase {
    teamId: string;
    dispatchId: string;
}
interface Trigger extends RecordBase {
    botId: string;
    prompt: string;
    enabled: boolean;
    revoked: boolean;
    tokenHash?: string;
    audit?: unknown;
}
export interface RemoteTurnReference {
    version: 1;
    clientId: string;
    botId: string;
    turnId: string;
    engine: string;
    deviceId: string;
    alias: string;
    receiptId: string;
    createdAt: string;
}
export interface RemoteTurnEvidence {
    receiptId: string;
    status: 'running' | 'completed' | 'failed' | 'interrupted';
    reply?: string | null;
    truncated?: boolean;
}
export interface RemoteCancelOutcome { cancelledBeforeAdmission: boolean; uncertainEffects: boolean; alreadyFinished: boolean }
export interface RemoteTurnAudit {
    state: 'uncertain' | 'confirmed';
    observedStatus?: RemoteTurnEvidence['status'];
    uncertainEffects: boolean;
    cancelRequestedAt?: string;
    cancelAcknowledgedAt?: string;
    cancelOutcome?: RemoteCancelOutcome;
    checkedAt?: string;
    reconciledFrom?: 'failed' | 'interrupted';
}
export function remoteTurnReceiptId(clientId: string, botId: string, turnId: string): string {
    return 'remote-' + createHash('sha256').update(JSON.stringify([clientId, botId, turnId])).digest('hex');
}
export interface BotTurn extends RecordBase {
    preview?: string;
    previewTruncated?: boolean;
    previewVersion?: string;
    botId: string;
    prompt: string;
    status: 'running' | 'completed' | 'failed' | 'interrupted';
    reply?: string | null;
    createdAt?: string | null;
    finishedAt?: string | null;
    refreshAvailable?: boolean;
    remote?: RemoteTurnAudit;
}
interface Offer extends RecordBase {
    draft: BotProfileInput;
    status: 'pending' | 'accepted' | 'declined';
    botId: string | null;
    decisionNote: string | null;
    trusted: boolean;
    approvalGranted: boolean;
}
export interface BotProfile {
    conversationId: string;
    id: string;
    name: string;
    purpose: string;
    device: string;
    engine: string;
    toolScope: string;
    avatar: string;
    avatarBody: string | null;
    avatarSeed: number | null;
    createdAt: string;
    executionEnabled: boolean;
    validation: string;
    preview?: string;
}
const kinds = { profile: 'client_bot_profile_v1', device: 'client_bot_device_v1', team: 'client_bot_team_v1', member: 'client_bot_team_member_v1', dispatch: 'client_bot_dispatch_v1', cancellation: 'client_bot_dispatch_cancellation_v1', trigger: 'client_bot_trigger_v1', turn: 'client_bot_turn_v1', offer: 'client_bot_offer_v1' } as const;
const colours = new Set(['initial', 'leaf', 'blue', 'red', 'orange', 'moon', 'cyan', 'pink', 'spark', 'teal', 'coral', 'clay', 'silver', 'chrome']);
const bodies = new Set(['kit', 'pip', 'hop', 'bruin', 'boo', 'mochi', 'loaf', 'cheep', 'ribbit', 'goo', 'puff', 'sprout', 'drip', 'hearty', 'starry', 'hoot', 'boxo', 'egg', 'wisp', 'tofu', 'lofi-hitori', 'lofi-nijika', 'lofi-ryo', 'lofi-ikuyo']);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fold = (value: string) => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const now = () => new Date().toISOString();
const text = (value: unknown, limit: number, label: string) => { if (typeof value !== 'string' || !value.trim() || value.trim().length > limit)
    throw new RangeError(`Invalid ${label}.`); return value.trim(); };
function requestId(id: string) { if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(id))
    throw new RangeError('Invalid request ID.'); return id; }
/** Matches the original team dispatch member request identity. */
export function memberTurnId(teamId: string, dispatchId: string, botId: string): string { return hash(JSON.stringify([teamId, dispatchId, botId])); }
/** Shared named Bot registry; the caller owns Store lifetime and asynchronous execution.
 * All read/validate/write mutations acquire the Store's immediate writer transaction.
 * Imported execution, triggers, and offers retain revoked/untrusted audit authority.
 */
export class ClientBotRegistry {
    constructor(private readonly store: Store, private readonly inventory: RegistryDevice[] | (() => RegistryDevice[]) = []) { }
    private atomic<T>(work: () => T): T { return this.store.atomic(work, 'immediate'); }
    private all<T>(kind: keyof typeof kinds): T[] { return this.store.listDocs<T>(kinds[kind]); }
    private get<T>(kind: keyof typeof kinds, id: string): T | undefined { return this.store.getDoc<T>(kinds[kind], id); }
    private put<T extends RecordBase>(kind: keyof typeof kinds, record: T): T { this.store.putDoc(kinds[kind], record.id, record); return record; }
    private base(kind: keyof typeof kinds, id: string = randomUUID()): RecordBase { return { id, version: 1, order: Math.max(-1, ...this.all<RecordBase>(kind).map(row => row.order ?? 0)) + 1 }; }
    private requireProfile(id: string): Profile { const bot = this.get<Profile>('profile', id); if (!bot)
        throw new RangeError('Bot not found.'); return bot; }
    private unique(kind: 'profile' | 'team' | 'device', field: 'name' | 'alias', value: string, except?: string) {
        if (this.all<RecordBase & {
            name?: string;
            alias?: string;
        }>(kind).some(row => row.id !== except && fold(row[field] ?? '') === fold(value)))
            throw new RangeError(`Duplicate ${field}.`);
    }
    private validateRuntime(device: string, engine: string, scope: string) {
        const inventory = typeof this.inventory === 'function' ? this.inventory() : this.inventory;
        const entry = inventory.find(item => item.id === device && item.status === 'ready' && item.engines.includes(engine));
        if (!entry)
            throw new RangeError('The selected Agent is unavailable on this device.');
        if (scope !== 'default' && (scope !== 'conversation' || device !== 'local' || engine !== 'ds-agent' || !entry.toolScopes?.includes(scope)))
            throw new RangeError('The selected Agent does not support this tool scope.');
    }
    private normalize(input: BotProfileInput) {
        const name = text(input?.name, 80, 'Bot name');
        const purpose = text(input?.purpose, 1000, 'Bot purpose');
        this.validateRuntime(input.device, input.engine, 'default');
        const avatar = input.avatar ?? 'initial';
        const avatarBody = input.avatarBody ?? null;
        this.validateAvatar(avatar, avatarBody);
        return { name, purpose, device: input.device, engine: input.engine, avatar, avatarBody };
    }
    private validateAvatar(avatar: string, body: string | null) { if (!colours.has(avatar) || (body !== null && !bodies.has(body)))
        throw new RangeError('Unknown avatar.'); }
    private project(bot: Profile): BotProfile { return { id: bot.id, conversationId: this.getConversationId(bot.id), name: bot.name, purpose: bot.purpose, createdAt: bot.createdAt, avatar: bot.avatar, avatarBody: bot.avatarBody, avatarSeed: bot.avatarSeed, device: bot.execution.deviceId ?? bot.execution.device, engine: bot.execution.engine, toolScope: bot.execution.toolScope, executionEnabled: bot.execution.enabled, validation: bot.execution.validation }; }
    getConversationId(botId: string): string { const profile = this.requireProfile(botId); if (profile.conversationId !== undefined) { if (!validDesktopConversationId(profile.conversationId)) throw new RangeError('Invalid native conversation identity.'); return profile.conversationId; } return `bot-${hash(botId).slice(0, 60)}`; }
    list(): BotProfile[] { return this.all<Profile>('profile').map(bot => this.project(bot)).sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)); }
    getProfile(id: string): BotProfile | undefined { const bot = this.get<Profile>('profile', id); return bot && this.project(bot); }
    listWithPreviews(): BotProfile[] { return this.list().map(bot => { const turn = this.history(bot.id).filter(row => row.status === 'completed').at(-1); return turn ? { ...bot, preview: (turn.reply || turn.prompt).slice(0, 180) } : bot; }); }
    create(input: BotProfileInput): BotProfile {
        return this.atomic(() => {
            const profile = this.normalize(input);
            this.unique('profile', 'name', profile.name);
            let seed = 2166136261;
            for (const character of profile.name)
                seed = Math.imul(seed ^ character.codePointAt(0)!, 16777619);
            const saved = this.put<Profile>('profile', { ...this.base('profile'), name: profile.name, purpose: profile.purpose, avatar: profile.avatar, avatarBody: profile.avatarBody, avatarSeed: seed >>> 0, createdAt: now(), execution: { enabled: true, validation: 'validated', device: profile.device, deviceId: profile.device === 'local' ? null : profile.device, engine: profile.engine, toolScope: 'default' }, approvalGranted: false });
            return this.project(saved);
        });
    }
    updateProfile(id: string, input: Partial<BotProfileInput>): BotProfile | null | undefined {
        return this.atomic(() => {
            const current = this.get<Profile>('profile', id);
            if (!current)
                return undefined;
            const name = text(input.name ?? current.name, 80, 'Bot name');
            const purpose = text(input.purpose ?? current.purpose, 1000, 'Bot purpose');
            this.unique('profile', 'name', name, id);
            const old = current.execution;
            const device = input.device ?? old.deviceId ?? old.device;
            const engine = input.engine ?? old.engine;
            const toolScope = input.toolScope ?? old.toolScope;
            const changed = device !== (old.deviceId ?? old.device) || engine !== old.engine || toolScope !== old.toolScope;
            if (changed) {
                this.validateRuntime(device, engine, toolScope);
                if (this.history(id).some(row => row.status === 'running'))
                    return null;
            }
            // Editing identity never grants imported pending execution. Runtime revalidation is explicit.
            const execution = changed ? { ...old, device, deviceId: device === 'local' ? null : device, engine, toolScope, enabled: old.enabled, validation: old.enabled ? 'validated' : 'pending' } : old;
            if (toolScope !== 'conversation' && old.toolScope === 'conversation')
                this.revokeTrigger(id);
            return this.project(this.put('profile', { ...current, name, purpose, execution }));
        });
    }
    /** Explicit owner action to validate an imported execution target, never an incidental read. */
    validateExecution(id: string): BotProfile {
        return this.atomic(() => {
            const bot = this.requireProfile(id);
            const execution = bot.execution;
            this.validateRuntime(execution.deviceId ?? execution.device, execution.engine, execution.toolScope);
            return this.project(this.put('profile', { ...bot, execution: { ...execution, enabled: true, validation: 'validated' } }));
        });
    }
    setAvatar(id: string, avatar?: string, body?: string | null): BotProfile | undefined {
        return this.atomic(() => {
            const bot = this.get<Profile>('profile', id);
            if (!bot)
                return undefined;
            const colour = avatar ?? bot.avatar;
            const shape = body === undefined ? bot.avatarBody : body;
            this.validateAvatar(colour, shape);
            return this.project(this.put('profile', { ...bot, avatar: colour, avatarBody: shape }));
        });
    }
    listDevices() { return this.all<Device>('device').sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)).map(({ id, label, alias, enabled }) => ({ id, label, alias, enabled })); }
    addDevice(input: {
        label: string;
        alias: string;
    }) {
        return this.atomic(() => {
            const label = text(input?.label, 80, 'device label');
            const alias = text(input?.alias, 80, 'device alias');
            if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(alias))
                throw new RangeError('Invalid SSH alias.');
            this.unique('device', 'alias', alias);
            const saved = this.put<Device>('device', { ...this.base('device', 'device-' + randomUUID()), label, alias, enabled: false });
            return { id: saved.id, label, alias, enabled: false };
        });
    }
    listTeams() { return this.store.readSnapshot(() => this.all<Team>('team').sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(team => ({ id: team.id, name: team.name, botIds: this.all<Member>('member').filter(member => member.teamId === team.id).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)).map(member => member.botId) }))); }
    createTeam(input: {
        name: string;
        botIds: string[];
    }) {
        return this.atomic(() => {
            const name = text(input?.name, 80, 'team name');
            const ids = input.botIds;
            if (!Array.isArray(ids) || ids.length < 2 || ids.length > 8 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length)
                throw new RangeError('Choose two to eight distinct Bots.');
            for (const id of ids)
                this.requireProfile(id);
            this.unique('team', 'name', name);
            const team = this.put<Team>('team', { ...this.base('team'), name });
            ids.forEach((botId, position) => this.put<Member>('member', { ...this.base('member'), teamId: team.id, botId, position }));
            return { id: team.id, name, botIds: [...ids] };
        });
    }
    listDispatches(teamId: string) { return this.all<Dispatch>('dispatch').filter(row => row.teamId === teamId).sort((a, b) => b.order - a.order).slice(0, 20).map(row => ({ id: row.requestId ?? row.id, prompt: row.prompt, createdAt: row.createdAt, executable: row.executable })); }
    private dispatch(teamId: string, id: string) { return this.all<Dispatch>('dispatch').find(row => row.teamId === teamId && (row.requestId ?? row.id) === id); }
    recordDispatch(teamId: string, id: string, input: string) {
        return this.atomic(() => {
            if (!this.get<Team>('team', teamId))
                throw new RangeError('Team not found.');
            requestId(id);
            const prompt = text(input, 6000, 'dispatch prompt');
            const saved = this.dispatch(teamId, id);
            if (saved) {
                if (saved.prompt !== prompt)
                    throw new RangeError('Dispatch ID is already in use.');
                return saved;
            }
            return this.put<Dispatch>('dispatch', { ...this.base('dispatch', `dispatch-${hash(JSON.stringify([teamId, id]))}`), requestId: id, teamId, prompt, createdAt: now(), executable: true });
        });
    }
    cancelDispatch(teamId: string, id: string): boolean {
        return this.atomic(() => {
            const dispatch = this.dispatch(teamId, id);
            if (!dispatch)
                return false;
            if (!this.isDispatchCancelled(teamId, id))
                this.put<Cancellation>('cancellation', { ...this.base('cancellation'), teamId, dispatchId: dispatch.id });
            return true;
        });
    }
    isDispatchCancelled(teamId: string, id: string): boolean { const dispatch = this.dispatch(teamId, id); return !!dispatch && this.all<Cancellation>('cancellation').some(row => row.teamId === teamId && row.dispatchId === dispatch.id); }
    history(botId: string): BotTurn[] { const recorded = this.all<BotTurn>('turn').filter(turn => turn.botId === botId).sort((a, b) => a.order - b.order); return projectConversationTurns(this.store, botId, this.getConversationId(botId), recorded); }
    recentCompletedTurns(botId: string) { return this.history(botId).filter(row => row.status === 'completed').slice(-10).map(({ prompt, reply, status }) => ({ prompt, reply, status })); }
    findTurn(botId: string, id: string): BotTurn | undefined { const turn = this.get<BotTurn>('turn', id); return turn?.botId === botId ? turn : undefined; }
    remoteTurnReference(botId: string, turnId: string): RemoteTurnReference | undefined {
        if (!this.findTurn(botId, turnId)) return undefined;
        const reference = this.store.getDoc<RemoteTurnReference>('client_remote_receipt_v1', JSON.stringify([botId, turnId]));
        return reference?.botId === botId && reference.turnId === turnId ? reference : undefined;
    }
    /** Only the admitted controller turn may bind an outbound execution endpoint. */
    bindRemoteTurn(input: Omit<RemoteTurnReference, 'version' | 'receiptId' | 'createdAt'>): RemoteTurnReference {
        return this.atomic(() => {
            const bot = this.project(this.requireProfile(input.botId));
            const turn = this.findTurn(input.botId, input.turnId);
            if (!turn || turn.status !== 'running' || input.deviceId === 'local' || !this.listDevices().some(device => device.id === input.deviceId && device.alias === input.alias) || !bot.executionEnabled || bot.validation !== 'validated' || bot.device !== input.deviceId || bot.engine !== input.engine || bot.toolScope !== 'default'
                || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.clientId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(input.alias)) throw new RangeError('Invalid admitted remote turn binding.');
            const prior = this.remoteTurnReference(input.botId, input.turnId);
            const receiptId = remoteTurnReceiptId(input.clientId, input.botId, input.turnId);
            if (prior) {
                if (['clientId', 'botId', 'turnId', 'engine', 'deviceId', 'alias'].some(key => prior[key as keyof RemoteTurnReference] !== input[key as keyof typeof input]) || prior.receiptId !== receiptId) throw new RangeError('Remote turn binding changed.');
                return prior;
            }
            const reference: RemoteTurnReference = { ...input, version: 1, receiptId, createdAt: now() };
            this.store.putDoc('client_remote_receipt_v1', JSON.stringify([input.botId, input.turnId]), reference);
            this.put('turn', { ...turn, refreshAvailable: true, remote: { state: 'uncertain', uncertainEffects: true } });
            return reference;
        });
    }
    private requireRemoteReference(botId: string, turnId: string, reference: RemoteTurnReference): BotTurn {
        const saved = this.remoteTurnReference(botId, turnId);
        if (!saved || ['clientId', 'botId', 'turnId', 'engine', 'deviceId', 'alias', 'receiptId', 'createdAt', 'version'].some(key => saved[key as keyof RemoteTurnReference] !== reference[key as keyof RemoteTurnReference])
            || saved.receiptId !== remoteTurnReceiptId(saved.clientId, botId, turnId)) throw new RangeError('Remote receipt reference does not match this turn.');
        const profile = this.project(this.requireProfile(botId));
        if (profile.device !== saved.deviceId || profile.engine !== saved.engine || !this.listDevices().some(device => device.id === saved.deviceId && device.alias === saved.alias)) throw new RangeError('Original remote endpoint binding changed.');
        return this.findTurn(botId, turnId)!;
    }
    noteRemoteCancellation(botId: string, turnId: string, reference: RemoteTurnReference, outcome?: RemoteCancelOutcome): BotTurn {
        return this.atomic(() => {
            const turn = this.requireRemoteReference(botId, turnId, reference);
            if (turn.status === 'completed') return turn;
            if (outcome && ['cancelledBeforeAdmission', 'uncertainEffects', 'alreadyFinished'].some(key => typeof outcome[key as keyof RemoteCancelOutcome] !== 'boolean')) throw new RangeError('Invalid remote cancellation evidence.');
            return this.put('turn', { ...turn, refreshAvailable: !outcome?.cancelledBeforeAdmission, remote: { ...turn.remote, state: 'uncertain', uncertainEffects: outcome?.uncertainEffects ?? true, cancelRequestedAt: turn.remote?.cancelRequestedAt ?? now(), ...(outcome ? { cancelAcknowledgedAt: now(), cancelOutcome: { ...outcome } } : {}) } });
        });
    }
    /** Read-only remote status evidence can correct an uncertain local terminal
     * attempt. It never starts execution, enables a profile, or rewrites a known
     * completed local result. Cancellation request/ack audit remains intact.
     */
    reconcileRemoteTurn(botId: string, turnId: string, reference: RemoteTurnReference, evidence: RemoteTurnEvidence): BotTurn {
        return this.atomic(() => {
            const turn = this.requireRemoteReference(botId, turnId, reference);
            if (turn.status === 'completed') return turn;
            if (evidence.receiptId !== reference.receiptId || !['running', 'completed', 'failed', 'interrupted'].includes(evidence.status) || evidence.truncated
                || (evidence.reply != null && (typeof evidence.reply !== 'string' || Buffer.byteLength(evidence.reply) > 131072)) || (evidence.status === 'completed' && !evidence.reply?.trim())) throw new RangeError('Remote evidence does not match the original receipt.');
            const terminal = evidence.status !== 'running';
            const corrected = turn.status !== 'running' && terminal;
            const remote: RemoteTurnAudit = { ...turn.remote, state: terminal ? 'confirmed' : 'uncertain', observedStatus: evidence.status, uncertainEffects: evidence.status !== 'completed' && turn.remote?.cancelOutcome?.cancelledBeforeAdmission !== true, checkedAt: now(), ...(corrected && (turn.status === 'failed' || turn.status === 'interrupted') ? { reconciledFrom: turn.remote?.reconciledFrom ?? turn.status } : {}) };
            return this.put('turn', { ...turn, ...(corrected ? { status: evidence.status as BotTurn['status'], reply: evidence.reply ?? null, finishedAt: now() } : {}), refreshAvailable: evidence.status !== 'completed' && remote.uncertainEffects, remote });
        });
    }
    beginTurn(botId: string, id: string, input: string): {
        started: boolean;
        turn: BotTurn;
    } {
        return this.atomic(() => {
            const prompt = text(input, 6000, 'message');
            requestId(id);
            const bot = this.requireProfile(botId);
            const existing = this.get<BotTurn>('turn', id);
            if (existing) {
                if (existing.botId !== botId || existing.prompt !== prompt)
                    throw new RangeError('Turn ID is already in use.');
                return { started: false, turn: existing };
            }
            if (!bot.execution.enabled || bot.execution.validation !== 'validated')
                throw new RangeError('Bot execution requires validation.');
            this.validateRuntime(bot.execution.deviceId ?? bot.execution.device, bot.execution.engine, bot.execution.toolScope);
            if (this.history(botId).some(turn => turn.status === 'running'))
                throw new RangeError('Bot already has a running turn.');
            const turn = this.put<BotTurn>('turn', { ...this.base('turn', id), botId, prompt, status: 'running', createdAt: now(), reply: null, finishedAt: null });
            return { started: true, turn };
        });
    }
    setTurnPreview(botId: string, id: string, value?: string, truncated = false): boolean {
        return this.atomic(() => {
            const turn = this.findTurn(botId, id);
            if (!turn || turn.status !== 'running') return false;
            let preview = value?.slice(0, 16384);
            if (preview !== undefined) {
                while (Buffer.byteLength(preview) > 16384) preview = preview.slice(0, -1);
                if (/[\uD800-\uDBFF]$/.test(preview)) preview = preview.slice(0, -1);
            }
            const previewTruncated = value !== undefined ? truncated || preview !== value : undefined;
            if (turn.preview === preview && turn.previewTruncated === previewTruncated) return true;
            this.put('turn', { ...turn, preview, previewTruncated, previewVersion: preview === undefined ? undefined : hash(JSON.stringify([preview, previewTruncated])) });
            return true;
        });
    }
    finishTurn(botId: string, id: string, input: {
        status: string;
        reply?: string | null;
    }): boolean {
        return this.atomic(() => {
            if (!['completed', 'failed', 'interrupted'].includes(input.status) || (input.reply != null && typeof input.reply !== 'string'))
                throw new RangeError('Invalid terminal result.');
            const turn = this.findTurn(botId, id);
            if (!turn || turn.status !== 'running')
                return false;
            this.put('turn', { ...turn, preview: undefined, previewTruncated: undefined, previewVersion: undefined, status: input.status as BotTurn['status'], reply: input.reply ?? null, finishedAt: now() });
            return true;
        });
    }
    interruptRunningTurns(): number { return this.atomic(() => { let count = 0; for (const turn of this.all<BotTurn>('turn'))
        if (turn.status === 'running') {
            this.put('turn', { ...turn, preview: undefined, previewTruncated: undefined, previewVersion: undefined, status: 'interrupted', finishedAt: now() });
            count++;
        } return count; }); }
    readTrigger(botId: string): {
        enabled: boolean;
        prompt: string;
        revoked: boolean;
    } | undefined { const entry = this.all<Trigger>('trigger').find(row => row.botId === botId); return entry && { enabled: entry.enabled && !entry.revoked, prompt: entry.prompt, revoked: entry.revoked }; }
    private revokeTrigger(botId: string) { for (const entry of this.all<Trigger>('trigger'))
        if (entry.botId === botId)
            this.put('trigger', { ...entry, enabled: false, revoked: true, tokenHash: undefined }); }
    configureTrigger(botId: string, input: {
        enabled: boolean;
        prompt?: string;
    }): {
        enabled: boolean;
        prompt?: string;
        token?: string;
    } {
        return this.atomic(() => {
            const bot = this.requireProfile(botId);
            if (input.enabled === false) {
                this.revokeTrigger(botId);
                return { enabled: false };
            }
            const prompt = text(input.prompt, 2400, 'trigger prompt');
            if (input.enabled !== true || bot.execution.toolScope !== 'conversation' || !bot.execution.enabled || bot.execution.validation !== 'validated')
                throw new RangeError('Triggers require a validated conversation-only Bot.');
            this.validateRuntime(bot.execution.deviceId ?? bot.execution.device, bot.execution.engine, bot.execution.toolScope);
            const token = randomBytes(32).toString('base64url');
            const existing = this.all<Trigger>('trigger').find(row => row.botId === botId);
            this.put<Trigger>('trigger', { ...(existing ?? this.base('trigger')), botId, prompt, enabled: true, revoked: false, tokenHash: hash(token) });
            return { enabled: true, prompt, token };
        });
    }
    authenticateTrigger(botId: string, authorization: string): string | undefined {
        if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))
            return undefined;
        return this.store.readSnapshot(() => {
            const bot = this.get<Profile>('profile', botId);
            const entry = this.all<Trigger>('trigger').find(row => row.botId === botId);
            if (!bot?.execution.enabled || bot.execution.validation !== 'validated' || bot.execution.toolScope !== 'conversation' || !entry?.enabled || entry.revoked || !entry.tokenHash || !/^[a-f0-9]{64}$/.test(entry.tokenHash))
                return undefined;
            try {
                this.validateRuntime(bot.execution.deviceId ?? bot.execution.device, bot.execution.engine, bot.execution.toolScope);
            }
            catch {
                return undefined;
            }
            return timingSafeEqual(Buffer.from(entry.tokenHash, 'hex'), Buffer.from(hash(authorization.slice(7)), 'hex')) ? entry.prompt : undefined;
        });
    }
    propose(input: BotProfileInput) { return this.atomic(() => { const draft = this.normalize(input); return this.put<Offer>('offer', { ...this.base('offer'), draft, status: 'pending', botId: null, decisionNote: null, trusted: false, approvalGranted: false }); }); }
    listOffers(): Offer[] { return this.all<Offer>('offer').sort((a, b) => b.order - a.order).slice(0, 100); }
    decideOffer(id: string, decision: string, note = '') {
        return this.atomic(() => {
            if (!['accepted', 'declined'].includes(decision) || typeof note !== 'string' || note.length > 1000)
                throw new RangeError('Invalid offer decision.');
            const offer = this.get<Offer>('offer', id);
            if (!offer)
                throw new RangeError('Offer not found.');
            if (offer.status !== 'pending' && offer.status !== decision)
                throw new RangeError('The offer already has a different decision.');
            if (offer.status === 'pending') {
                const botId = decision === 'accepted' ? this.create(offer.draft).id : null;
                this.put('offer', { ...offer, status: decision as Offer['status'], botId, decisionNote: note.trim() || null });
            }
            const saved = this.get<Offer>('offer', id)!;
            return { id, status: saved.status, botId: saved.botId, ...(saved.decisionNote ? { decisionNote: saved.decisionNote } : {}) };
        });
    }
}
