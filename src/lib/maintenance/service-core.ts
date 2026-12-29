import { createHash } from 'node:crypto';
import type { Memory, MemorySource } from '@/lib/memory/types';
import { SHARED_PROJECT_ID, assertProjectId } from '@/lib/slug';
import {
  deriveLegacyReview,
  MISSING_LINK_GRACE_DAYS,
  reviewSchedule,
  retryReviewAt,
} from '@/lib/maintenance/policy';
import { MaintenanceProposalSchema, type MaintenanceEvidence, type MaintenanceProposal } from '@/lib/maintenance/proposal';
import type { SourceFetchResult } from '@/lib/maintenance/source-policy';
import type { MemoryServicePort } from '@/lib/memory/port';
import type {
  MaintenancePage,
  MutationAction,
  MutationResult,
} from '@/lib/maintenance/store';

export type FetchSource = (url: string) => Promise<SourceFetchResult>;

export interface MaintenanceServiceOptions {
  now?: () => string;
  pageSize?: number;
  fetchSource?: FetchSource;
}

/** Workers-safe: 出典URLの取得関数を呼び出し側が必ず渡す(Cloud Runの既定は`service.ts`)。 */
export type MaintenanceServiceCoreOptions = MaintenanceServiceOptions & { fetchSource: FetchSource };
interface EvidenceText {
  evidence: MaintenanceEvidence;
  quote: string;
  source_check?: { source_index: number; checked_at: string; content_hash: string };
}

function timestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
}

async function evidenceFor(
  evidence: MaintenanceEvidence[],
  records: Map<string, { memory: Memory; content_hash: string }>,
  fetchSource: (url: string) => Promise<SourceFetchResult>,
): Promise<EvidenceText[] | null> {
  const output: EvidenceText[] = [];
  for (const item of evidence) {
    const record = records.get(item.memory_id);
    if (!record || item.content_hash !== record.content_hash) return null;
    let text = record.memory.body;
    let source_check: EvidenceText['source_check'];
    if (item.source_index !== undefined) {
      const source = record.memory.sources?.[item.source_index];
      if (!source || source.kind !== 'url') return null;
      let fetched: SourceFetchResult;
      try { fetched = await fetchSource(source.url); } catch { return null; }
      if (fetched.status !== 'ok' || fetched.content_hash !== item.source_content_hash) return null;
      text = fetched.text;
      source_check = {
        source_index: item.source_index,
        checked_at: fetched.checked_at,
        content_hash: fetched.content_hash,
      };
    }
    if (item.end > text.length) return null;
    const quote = text.slice(item.start, item.end).trim();
    if (!quote) return null;
    output.push({ evidence: item, quote, source_check });
  }
  return output;
}

function citesEvery(evidence: EvidenceText[], ids: string[]): boolean {
  return ids.every((id) => evidence.some((item) => item.evidence.memory_id === id));
}

function hasEveryUrlSource(memory: Memory, evidence: EvidenceText[]): boolean {
  return (memory.sources ?? []).every((source, index) => source.kind !== 'url'
    || evidence.some((item) => item.evidence.memory_id === memory.id && item.evidence.source_index === index));
}

function sourcesWithChecks(memory: Memory, evidence: EvidenceText[]): MemorySource[] | undefined {
  const checks = new Map<number, NonNullable<EvidenceText['source_check']>>();
  for (const item of evidence) {
    if (item.evidence.memory_id === memory.id && item.source_check) checks.set(item.source_check.source_index, item.source_check);
  }
  if (checks.size === 0 || !memory.sources) return memory.sources;
  return memory.sources.map((source, index) => {
    const check = checks.get(index);
    return source.kind === 'url' && check
      ? { ...source, last_checked_at: check.checked_at, content_hash: check.content_hash }
      : source;
  });
}

function operationId(value: unknown): string {
  if (typeof value === 'object' && value !== null && 'operation_id' in value
    && typeof (value as { operation_id: unknown }).operation_id === 'string') {
    return (value as { operation_id: string }).operation_id.slice(0, 128) || 'invalid-proposal';
  }
  return 'invalid-proposal';
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function proposalHash(proposal: MaintenanceProposal): string {
  return createHash('sha256').update(stableJson(proposal), 'utf8').digest('hex');
}

function conflict(operation_id: string): MutationResult {
  return { operation_id, outcome: 'conflict', memory_ids: [], revision_ids: [] };
}

/**
 * 置き換えの根拠は、有効な記憶の`supersedes`指定に限る。本文や出典ページに「置き換え」等の語が
 * あっても、何が何を置き換えたのかは分からないので使わない。sessionは保管日数で消えるので、
 * 他の型の記憶の置き換え先にすると両方が失われる。指定より後に書き直した対象も残す。
 */
function replacementIsClear(memory: Memory, replacement: Memory): boolean {
  return replacement.supersedes.includes(memory.name) && !memory.supersedes.includes(replacement.name)
    && (replacement.type !== 'session' || memory.type === 'session')
    && Date.parse(memory.updated_at) <= Date.parse(replacement.updated_at);
}

export class MaintenanceServiceCore {
  private readonly now: () => string;
  private readonly pageSize: number;
  private readonly fetchSource: FetchSource;

  constructor(private readonly source: MemoryServicePort, options: MaintenanceServiceCoreOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.pageSize = Math.min(500, Math.max(1, Math.floor(options.pageSize ?? 100)));
    this.fetchSource = options.fetchSource;
  }

  async snapshot(projectIdInput: string, nowInput: string, after?: string): Promise<MaintenancePage> {
    const projectId = assertProjectId(projectIdInput);
    if (projectId === SHARED_PROJECT_ID) throw new Error('shared project is excluded from ordinary maintenance');
    const now = new Date(nowInput);
    if (Number.isNaN(now.getTime())) throw new Error('maintenance timestamp must be valid');
    const nowIso = now.toISOString();
    const settings = await this.source.maintenanceStore.getSettings(projectId);
    if (!settings.enabled) throw new Error('maintenance is not enabled for this project');
    const page = await this.source.listMaintenanceMemories(projectId, after, this.pageSize);
    const memories: MaintenancePage['memories'] = [];

    for (const item of page.items) {
      const missingLinks: string[] = [];
      for (const name of new Set(item.memory.links)) {
        if (await this.source.maintenanceNameExists(projectId, name)) {
          await this.source.maintenanceStore.clearLinkObservation(projectId, item.memory.id, name);
          continue;
        }
        const observation = await this.source.maintenanceStore.observeLinkIfAbsent(projectId, item.memory.id, name, nowIso);
        const firstSeen = timestamp(observation.first_seen_at);
        if (firstSeen !== null && now.getTime() - firstSeen >= MISSING_LINK_GRACE_DAYS * 24 * 60 * 60 * 1000) missingLinks.push(name);
      }
      memories.push({
        memory: item.memory,
        content_hash: item.content_hash,
        due: Date.parse(deriveLegacyReview(item.memory, settings)) <= now.getTime(),
        missing_links: missingLinks,
      });
    }
    return { memories, settings_version: settings.version, next_page: page.next_after };
  }

  async apply(projectIdInput: string, proposalInput: unknown): Promise<MutationResult> {
    const projectId = assertProjectId(projectIdInput);
    const id = operationId(proposalInput);
    if (projectId === SHARED_PROJECT_ID) return conflict(id);
    const parsed = MaintenanceProposalSchema.safeParse(proposalInput);
    if (!parsed.success) return conflict(id);
    const proposal: MaintenanceProposal = parsed.data;
    const fingerprint = proposalHash(proposal);
    const previous = await this.source.maintenanceStore.checkOperation(projectId, proposal.operation_id, fingerprint);
    if (previous) return previous;
    const now = new Date(this.now());
    if (Number.isNaN(now.getTime())) return conflict(proposal.operation_id);
    const nowIso = now.toISOString();
    const settings = await this.source.maintenanceStore.getSettings(projectId);
    if (!settings.enabled || settings.version !== proposal.settings_version) return conflict(proposal.operation_id);

    const memoryId = proposal.action.memory_id;
    const target = await this.source.getMaintenanceMemory(projectId, memoryId);
    if (!target || (target.memory.status ?? 'active') !== 'active'
      || !Object.hasOwn(proposal.expected_hashes, memoryId)
      || proposal.expected_hashes[memoryId] !== target.content_hash) return conflict(proposal.operation_id);
    const memory = target.memory;
    const records = new Map<string, { memory: Memory; content_hash: string }>([[memoryId, target]]);
    // 変更しない記憶を引用できるのは、置き換えによるアーカイブの置き換え先1件だけ。
    const otherIds = [...new Set(proposal.evidence.map((item) => item.memory_id))].filter((id) => !records.has(id));
    let replacement: Memory | undefined;
    if (otherIds.length > 0) {
      if (proposal.action.type !== 'archive' || proposal.action.archive_reason !== 'superseded' || otherIds.length > 1) {
        return conflict(proposal.operation_id);
      }
      const current = await this.source.getMaintenanceMemory(projectId, otherIds[0]!);
      if (!current || (current.memory.status ?? 'active') !== 'active') return conflict(proposal.operation_id);
      records.set(otherIds[0]!, current);
      replacement = current.memory;
    }
    const evidence = await evidenceFor(proposal.evidence, records, this.fetchSource);
    if (!evidence) return conflict(proposal.operation_id);
    let action: MutationAction;

    switch (proposal.action.type) {
      case 'review': {
        if (proposal.reason_code !== proposal.action.review_state) return conflict(proposal.operation_id);
        if (proposal.action.review_state !== 'fetch_failed' && !citesEvery(evidence, [memory.id])) return conflict(proposal.operation_id);
        if (proposal.action.review_state === 'confirmed'
          && ((proposal.confidence ?? 0) < 0.9 || !hasEveryUrlSource(memory, evidence))) return conflict(proposal.operation_id);
        const nextReviewAt = proposal.action.review_state === 'confirmed'
          ? reviewSchedule(memory.type, nowIso, settings).next_review_at
          : retryReviewAt(nowIso);
        action = {
          type: 'review', memory_id: memory.id, review_state: proposal.action.review_state,
          next_review_at: nextReviewAt,
          sources: sourcesWithChecks(memory, evidence),
        };
        break;
      }
      case 'archive': {
        const reason = proposal.action.archive_reason;
        if (proposal.reason_code !== reason || !citesEvery(evidence, [memory.id])) return conflict(proposal.operation_id);
        if (reason === 'session_aged') {
          if (memory.type !== 'session' || Date.parse(deriveLegacyReview(memory, settings)) > now.getTime()) return conflict(proposal.operation_id);
        } else if ((proposal.confidence ?? 0) < 0.9 || !replacement || !replacementIsClear(memory, replacement)) {
          return conflict(proposal.operation_id);
        }
        // 先に消すと、この記憶が置き換えた古い記憶が「置き換え済み」でなくなり、現役に見える。
        const supersededBy = await this.source.supersededByMap(projectId);
        if ([...supersededBy.values()].includes(memory.name)) return conflict(proposal.operation_id);
        // ownerが復元した記憶は、残すと決めたものとして扱う。
        const revisions = await this.source.listRevisionsAsync(projectId, memory.id);
        if (revisions.some((revision) => revision.reason_code === 'restored')) return conflict(proposal.operation_id);
        action = { type: 'archive', memory_id: memory.id, archive_reason: reason };
        break;
      }
      case 'prune_links': {
        if (proposal.reason_code !== 'missing_link' || !citesEvery(evidence, [memory.id])) return conflict(proposal.operation_id);
        const uniqueNames = [...new Set(proposal.action.names)];
        for (const name of uniqueNames) {
          if (!memory.links.includes(name) || await this.source.maintenanceNameExists(projectId, name)) return conflict(proposal.operation_id);
          const observation = await this.source.maintenanceStore.getLinkObservation(projectId, memory.id, name);
          const firstSeen = observation ? timestamp(observation.first_seen_at) : null;
          if (firstSeen === null || now.getTime() - firstSeen < MISSING_LINK_GRACE_DAYS * 24 * 60 * 60 * 1000) return conflict(proposal.operation_id);
        }
        action = { type: 'prune_links', memory_id: memory.id, names: uniqueNames };
        break;
      }
    }

    const result = await this.source.applyMutationAsync({
      operation_id: proposal.operation_id,
      project_id: projectId,
      idempotency_hash: fingerprint,
      expected_hashes: proposal.expected_hashes,
      expected_settings_version: proposal.settings_version,
      action,
      reason_code: proposal.reason_code,
      now: nowIso,
    });
    if (result.outcome === 'applied' && action.type === 'prune_links') {
      await Promise.all(action.names.map((name) => this.source.maintenanceStore.clearLinkObservation(projectId, action.memory_id, name)));
    }
    return result;
  }

  async exactDuplicatePairs(projectIdInput: string): Promise<Array<{ older_id: string; newer_id: string }>> {
    const projectId = assertProjectId(projectIdInput);
    if (projectId === SHARED_PROJECT_ID) return [];
    const settings = await this.source.maintenanceStore.getSettings(projectId);
    if (!settings.enabled) return [];
    const all: Memory[] = [];
    let after: string | undefined;
    do {
      const page = await this.source.listMaintenanceMemories(projectId, after, this.pageSize);
      all.push(...page.items.map((item) => item.memory));
      after = page.next_after ?? undefined;
    } while (after);
    const groups = new Map<string, Memory[]>();
    for (const memory of all) {
      const key = `${memory.type}\0${normalizeText(memory.body)}`;
      groups.set(key, [...(groups.get(key) ?? []), memory]);
    }
    const pairs: Array<{ older_id: string; newer_id: string }> = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id));
      for (let index = 1; index < group.length; index += 1) pairs.push({ older_id: group[0]!.id, newer_id: group[index]!.id });
    }
    return pairs;
  }
}
