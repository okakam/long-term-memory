import { z } from 'zod';

const MemoryIdSchema = z.string().min(1).max(128);
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

const EvidenceSchema = z.object({
  memory_id: MemoryIdSchema,
  content_hash: ContentHashSchema,
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  source_index: z.number().int().nonnegative().optional(),
  source_content_hash: ContentHashSchema.optional(),
}).strict()
  .refine((item) => item.end > item.start, 'evidence range must be non-empty')
  .refine((item) => (item.source_index === undefined) === (item.source_content_hash === undefined), 'source evidence needs both source fields');

/**
 * 人の確認なしに反映してよい操作だけを列挙する。本文の修正・統合と、完了・期限切れによる
 * アーカイブは、有効な内容を失う提案をserverで見分けられないので受け付けない。
 */
export const MaintenanceProposalActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('review'), memory_id: MemoryIdSchema, review_state: z.enum(['confirmed', 'ambiguous', 'fetch_failed']) }).strict(),
  z.object({ type: z.literal('archive'), memory_id: MemoryIdSchema, archive_reason: z.enum(['superseded', 'session_aged']) }).strict(),
  z.object({ type: z.literal('prune_links'), memory_id: MemoryIdSchema, names: z.array(z.string().min(1).max(256)).min(1).max(100) }).strict(),
]);

export const MaintenanceProposalSchema = z.object({
  operation_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  settings_version: z.number().int().nonnegative(),
  expected_hashes: z.record(z.string(), ContentHashSchema).refine((items) => Object.keys(items).length === 1),
  action: MaintenanceProposalActionSchema,
  reason_code: z.enum(['confirmed', 'ambiguous', 'fetch_failed', 'superseded', 'session_aged', 'missing_link']),
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(EvidenceSchema).max(100),
}).strict();

export type MaintenanceEvidence = z.infer<typeof EvidenceSchema>;
export type MaintenanceProposalAction = z.infer<typeof MaintenanceProposalActionSchema>;
export type MaintenanceProposal = z.infer<typeof MaintenanceProposalSchema>;
