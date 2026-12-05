import { EventEmitter } from 'events';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import path from 'path';
import { promises as fs } from 'fs';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { logger } from '@/utils/logger';
import { isUserSoftDeleted, isMissingDeletedAtColumnError } from '@/lib/userSoftDelete';
import {
  scheduleBackgroundPush,
  sendPushNotificationToTargets,
} from '@/services/pushService';

// Global Event Emitter and TTL caches anchored on globalThis so
// separate Next.js App Router route chunks share the exact same instances.
class MessengerEventEmitter extends EventEmitter {}

interface CachedUserEntry {
  value: UserSummary;
  expiresAt: number;
}

export interface SseTicketEntry {
  userId: string;
  tenantId: string;
  role: string;
  expiresAt: number;
}

const USER_DETAILS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const USER_DETAILS_CACHE_MAX = 1000;
const PROGRAM_GC_SYNC_TTL_MS = 60 * 1000; // 60 seconds
const SSE_TICKET_TTL_MS = 30 * 1000; // 30 seconds, single-use

export const MAX_MESSAGE_CONTENT_LENGTH = 4000;
export const MAX_ATTACHMENT_NAME_LENGTH = 255;
export const PRIVATE_MESSENGER_UPLOAD_DIR = path.join(process.cwd(), 'private_uploads');

const MESSAGE_SEND_LIMIT = { max: 30, windowMs: 60 * 1000 };
const CONVERSATION_CREATE_LIMIT = { max: 15, windowMs: 60 * 1000 };
const ATTACHMENT_UPLOAD_LIMIT = { max: 20, windowMs: 60 * 1000 };

const globalForMessenger = globalThis as typeof globalThis & {
  __bmdcMessengerEvents?: MessengerEventEmitter;
  __bmdcUserDetailsCache?: Map<string, CachedUserEntry>;
  __bmdcProgramGcSyncCache?: Map<string, number>;
  __bmdcProgramGcSyncInFlight?: Map<string, Promise<void>>;
  __bmdcMessengerSseTickets?: Map<string, SseTicketEntry>;
  __bmdcMessengerConsumedTicketJtis?: Map<string, number>;
  __bmdcMessengerRateLimits?: Map<string, number[]>;
};

export const messengerEvents =
  globalForMessenger.__bmdcMessengerEvents ??
  (globalForMessenger.__bmdcMessengerEvents = new MessengerEventEmitter());
messengerEvents.setMaxListeners(200);

const userDetailsCache =
  globalForMessenger.__bmdcUserDetailsCache ??
  (globalForMessenger.__bmdcUserDetailsCache = new Map<string, CachedUserEntry>());

const programGcSyncCache =
  globalForMessenger.__bmdcProgramGcSyncCache ??
  (globalForMessenger.__bmdcProgramGcSyncCache = new Map<string, number>());

const programGcSyncInFlight =
  globalForMessenger.__bmdcProgramGcSyncInFlight ??
  (globalForMessenger.__bmdcProgramGcSyncInFlight = new Map<string, Promise<void>>());

const sseTicketStore =
  globalForMessenger.__bmdcMessengerSseTickets ??
  (globalForMessenger.__bmdcMessengerSseTickets = new Map<string, SseTicketEntry>());

const rateLimitStore =
  globalForMessenger.__bmdcMessengerRateLimits ??
  (globalForMessenger.__bmdcMessengerRateLimits = new Map<string, number[]>());

/**
 * Clear in-memory Messenger TTL caches, rate-limit buckets, and SSE tickets (used by ?sync=1 and tests).
 */
export function clearMessengerCaches(): void {
  userDetailsCache.clear();
  programGcSyncCache.clear();
  programGcSyncInFlight.clear();
  sseTicketStore.clear();
  rateLimitStore.clear();
}

export const DEFAULT_BMDC_TENANT_ID = '194876de-a68c-4d33-8f80-c0978e5d44b3';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ATTACHMENT_FILENAME_REGEX = /^[0-9a-zA-Z._-]+$/;

export const STAFF_ROLES = [
  'local_admin',
  'staff_training_coordinator',
  'staff_inventory_manager',
] as const;

export const MESSENGER_ALLOWED_ROLES = [...STAFF_ROLES, 'trainee'] as const;

export const ACTIVE_ENROLLMENT_STATUSES = [
  'enrolled',
  'approved',
  'active',
  'completed',
  'in_progress',
] as const;

export const APPROVED_REGISTRATION_STATUSES = ['completed', 'approved'] as const;

export class MessengerError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number = 400) {
    super(message);
    this.name = 'MessengerError';
    this.statusCode = statusCode;
  }
}

export function isValidUuid(value?: string | null): value is string {
  return Boolean(value && UUID_REGEX.test(value));
}

/**
 * Enforce that Super Admin accounts are completely excluded from Messenger.
 */
export function assertNotSuperAdmin(role?: string | null): void {
  if (role === 'super_admin') {
    throw new MessengerError('Messenger is disabled for Super Admin accounts', 403);
  }
}

/**
 * Fail-closed tenant resolution for all Messenger operations:
 * rejects missing, malformed, or platform sentinel tenant IDs with 403.
 */
export function requireMessengerTenantId(tenantId?: string | null): string {
  if (!isValidUuid(tenantId)) {
    throw new MessengerError('Access denied: Valid organization tenant context is required', 403);
  }
  return tenantId;
}

/**
 * Fail-closed alias preserved for callers importing resolveTenantId.
 */
export function resolveTenantId(tenantId?: string | null): string {
  return requireMessengerTenantId(tenantId);
}

/**
 * Sliding-window per-user rate limit helper for messenger endpoints.
 */
export function enforceMessengerRateLimit(
  userId: string,
  bucket: 'send' | 'create_dm' | 'upload',
  limitConfig?: { max: number; windowMs: number }
): void {
  const { max, windowMs } =
    limitConfig ??
    (bucket === 'send'
      ? MESSAGE_SEND_LIMIT
      : bucket === 'create_dm'
      ? CONVERSATION_CREATE_LIMIT
      : ATTACHMENT_UPLOAD_LIMIT);

  const key = `${bucket}:${userId}`;
  const now = Date.now();
  const recent = (rateLimitStore.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= max) {
    rateLimitStore.set(key, recent);
    throw new MessengerError('Too many requests. Please wait a moment before trying again.', 429);
  }
  recent.push(now);
  rateLimitStore.set(key, recent);
}

/**
 * Verify uploaded file magic bytes match the declared extension so executable/HTML payloads
 * cannot be uploaded under a spoofed image/document extension.
 */
export function validateAttachmentMagicBytes(
  buffer: Buffer,
  ext: string
): { valid: boolean; kind: 'image' | 'file' } {
  if (buffer.length === 0) {
    return { valid: false, kind: 'file' };
  }

  const normalizedExt = ext.toLowerCase();
  const hasPrefix = (bytes: number[]) =>
    buffer.length >= bytes.length && bytes.every((b, idx) => buffer[idx] === b);

  switch (normalizedExt) {
    case '.jpg':
    case '.jpeg':
      return { valid: hasPrefix([0xff, 0xd8, 0xff]), kind: 'image' };
    case '.png':
      return { valid: hasPrefix([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), kind: 'image' };
    case '.gif': {
      const header = buffer.subarray(0, 6).toString('ascii');
      return { valid: header === 'GIF87a' || header === 'GIF89a', kind: 'image' };
    }
    case '.webp': {
      const riff = buffer.subarray(0, 4).toString('ascii');
      const webp = buffer.subarray(8, 12).toString('ascii');
      return { valid: buffer.length >= 12 && riff === 'RIFF' && webp === 'WEBP', kind: 'image' };
    }
    case '.pdf':
      return { valid: buffer.subarray(0, 5).toString('ascii') === '%PDF-', kind: 'file' };
    case '.docx':
    case '.xlsx':
      return {
        valid:
          hasPrefix([0x50, 0x4b, 0x03, 0x04]) ||
          hasPrefix([0x50, 0x4b, 0x05, 0x06]) ||
          hasPrefix([0x50, 0x4b, 0x07, 0x08]),
        kind: 'file',
      };
    case '.doc':
    case '.xls':
      return {
        valid: hasPrefix([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
        kind: 'file',
      };
    case '.txt': {
      // Reject NUL bytes (binary masquerading as text) and PE/ELF executables
      if (buffer.includes(0x00)) return { valid: false, kind: 'file' };
      if (hasPrefix([0x4d, 0x5a]) || hasPrefix([0x7f, 0x45, 0x4c, 0x46])) {
        return { valid: false, kind: 'file' };
      }
      return { valid: true, kind: 'file' };
    }
    default:
      return { valid: false, kind: 'file' };
  }
}

export function getPrivateAttachmentAbsolutePath(
  tenantId: string,
  conversationId: string,
  filename: string
): string {
  const safeTenant = requireMessengerTenantId(tenantId);
  if (!isValidUuid(conversationId)) {
    throw new MessengerError('Invalid conversationId', 400);
  }
  if (
    !filename ||
    !SAFE_ATTACHMENT_FILENAME_REGEX.test(filename) ||
    filename.includes('..') ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    throw new MessengerError('Invalid attachment filename', 400);
  }
  const baseDir = path.resolve(PRIVATE_MESSENGER_UPLOAD_DIR, safeTenant, 'messenger', conversationId);
  const fullPath = path.resolve(baseDir, filename);
  if (!fullPath.startsWith(baseDir + path.sep)) {
    throw new MessengerError('Invalid attachment path', 400);
  }
  return fullPath;
}

export function extractLegacyMessengerFilename(attachmentUrl: string, tenantId: string): string | null {
  const prefix = `/uploads/${tenantId}/messenger/`;
  if (!attachmentUrl.toLowerCase().startsWith(prefix.toLowerCase())) {
    return null;
  }
  const remainder = attachmentUrl.slice(prefix.length);
  if (!remainder || !SAFE_ATTACHMENT_FILENAME_REGEX.test(remainder) || remainder.includes('..')) {
    return null;
  }
  return remainder;
}

function validateAttachmentForConversation(
  attachment: MessageAttachment,
  conversationId: string,
  tenantId: string
): MessageAttachment {
  const rawUrl = String(attachment.url || '').replace(/\\/g, '/').trim();
  const privatePrefix = `/api/messages/${conversationId}/attachments/`;
  const legacyPrefix = `/uploads/${tenantId}/messenger/`;

  let safeFilename: string | null = null;
  if (rawUrl.toLowerCase().startsWith(privatePrefix.toLowerCase())) {
    const rest = rawUrl.slice(privatePrefix.length);
    if (rest && SAFE_ATTACHMENT_FILENAME_REGEX.test(rest) && !rest.includes('..')) {
      safeFilename = rest;
    }
  } else if (rawUrl.toLowerCase().startsWith(legacyPrefix.toLowerCase())) {
    const rest = rawUrl.slice(legacyPrefix.length);
    if (rest && SAFE_ATTACHMENT_FILENAME_REGEX.test(rest) && !rest.includes('..')) {
      safeFilename = rest;
    }
  }

  if (!safeFilename) {
    throw new MessengerError('Access denied: Attachment does not belong to this conversation', 403);
  }

  const normalizedType: 'image' | 'file' = attachment.type === 'image' ? 'image' : 'file';
  const cleanName = path
    .basename(String(attachment.name || safeFilename))
    .replace(/[\r\n\t\x00-\x1f]/g, '')
    .trim()
    .slice(0, MAX_ATTACHMENT_NAME_LENGTH);

  return {
    url: rawUrl.toLowerCase().startsWith(privatePrefix.toLowerCase())
      ? `${privatePrefix}${safeFilename}`
      : `${legacyPrefix}${safeFilename}`,
    type: normalizedType,
    name: cleanName || 'attachment',
  };
}

function normalizeEmail(email?: string | null): string {
  return String(email || '').trim().toLowerCase();
}

function chunkArray<T>(items: T[], chunkSize: number = 200): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function setCachedUserSummary(cacheKey: string, summary: UserSummary): void {
  if (userDetailsCache.size >= USER_DETAILS_CACHE_MAX && !userDetailsCache.has(cacheKey)) {
    const oldestKey = userDetailsCache.keys().next().value;
    if (oldestKey !== undefined) {
      userDetailsCache.delete(oldestKey);
    }
  }
  userDetailsCache.set(cacheKey, {
    value: summary,
    expiresAt: Date.now() + USER_DETAILS_CACHE_TTL_MS,
  });
}

export interface MessageAttachment {
  url: string;
  type: 'image' | 'file';
  name: string;
}

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  role: string;
  avatar?: string;
}

interface BasicUserRecord {
  id: string;
  email: string;
  username: string;
  role: string;
}

interface TraineeRecord {
  id: string;
  user_id?: string | null;
  first_name: string;
  last_name: string;
  email: string;
  photo_path?: string | null;
  thumbnail_path?: string | null;
  registration_status?: string | null;
  status?: string | null;
  deleted_at?: string | null;
  tenant_id?: string | null;
}

interface InstructorRecord {
  first_name: string;
  last_name: string;
  email: string;
  photo_path?: string | null;
}

function isActiveApprovedTrainee(trainee?: TraineeRecord | null): boolean {
  if (!trainee) return false;
  if (trainee.deleted_at) return false;
  if (
    trainee.registration_status &&
    !APPROVED_REGISTRATION_STATUSES.includes(
      trainee.registration_status as (typeof APPROVED_REGISTRATION_STATUSES)[number]
    )
  ) {
    return false;
  }
  return true;
}

function pickPreferredTrainee(current: TraineeRecord | undefined, candidate: TraineeRecord): TraineeRecord {
  if (!current) return candidate;
  const currentOk = isActiveApprovedTrainee(current);
  const candidateOk = isActiveApprovedTrainee(candidate);
  if (!currentOk && candidateOk) return candidate;
  return current;
}

/**
 * Resolves trainee records for a batch of trainee users across all 3 link paths:
 * 1. trainee_accounts (primary normalized link)
 * 2. trainees.user_id (legacy / post-approval column)
 * 3. case-insensitive trainees.email fallback (strictly scoped by tenantId when provided)
 */
export async function resolveTraineesForUsers(
  users: Pick<BasicUserRecord, 'id' | 'email' | 'role'>[],
  tenantId?: string
): Promise<Map<string, TraineeRecord>> {
  const traineeUsers = users.filter((u) => u.role === 'trainee');
  const traineeByUserId = new Map<string, TraineeRecord>();
  if (traineeUsers.length === 0) return traineeByUserId;

  const scopedTenantId = isValidUuid(tenantId) ? tenantId : undefined;
  const matchesTenant = (t: TraineeRecord): boolean =>
    !scopedTenantId ||
    !t.tenant_id ||
    t.tenant_id.toLowerCase() === scopedTenantId.toLowerCase();

  const traineeSelect =
    'id, user_id, first_name, last_name, email, photo_path, thumbnail_path, registration_status, status, deleted_at, tenant_id';

  // Stage 1: trainee_accounts join
  const allTraineeUserIds = traineeUsers.map((u) => u.id);
  for (const idChunk of chunkArray(allTraineeUserIds)) {
    let query = supabaseAdmin
      .from('trainee_accounts')
      .select(`user_id, trainee_id, tenant_id, trainees(${traineeSelect})`)
      .in('user_id', idChunk);
    if (scopedTenantId) {
      query = query.eq('tenant_id', scopedTenantId);
    }
    const { data: accountLinks } = await query;

    for (const row of accountLinks || []) {
      const joined = Array.isArray((row as any).trainees)
        ? (row as any).trainees[0]
        : (row as any).trainees;
      if (joined && row.user_id && matchesTenant(joined as TraineeRecord)) {
        traineeByUserId.set(
          row.user_id,
          pickPreferredTrainee(traineeByUserId.get(row.user_id), joined as TraineeRecord)
        );
      }
    }
  }

  // Stage 2: direct trainees.user_id fallback
  const unmappedAfterStage1 = traineeUsers.filter((u) => !traineeByUserId.has(u.id));
  if (unmappedAfterStage1.length > 0) {
    for (const idChunk of chunkArray(unmappedAfterStage1.map((u) => u.id))) {
      let query = supabaseAdmin
        .from('trainees')
        .select(traineeSelect)
        .in('user_id', idChunk);
      if (scopedTenantId) {
        query = query.eq('tenant_id', scopedTenantId);
      }
      const { data: directTrainees } = await query;

      for (const t of (directTrainees || []) as TraineeRecord[]) {
        if (t.user_id && matchesTenant(t)) {
          traineeByUserId.set(
            t.user_id,
            pickPreferredTrainee(traineeByUserId.get(t.user_id), t)
          );
        }
      }
    }
  }

  // Stage 3: case-insensitive email fallback (strictly scoped by tenantId when provided)
  const unmappedAfterStage2 = traineeUsers.filter(
    (u) => !traineeByUserId.has(u.id) && normalizeEmail(u.email)
  );
  if (unmappedAfterStage2.length > 0) {
    const emailCandidates = Array.from(
      new Set(
        unmappedAfterStage2.flatMap((u) => {
          const raw = String(u.email || '').trim();
          const lower = normalizeEmail(u.email);
          return raw && raw !== lower ? [raw, lower] : [lower];
        })
      )
    );

    const traineeByEmail = new Map<string, TraineeRecord>();
    for (const emailChunk of chunkArray(emailCandidates)) {
      let query = supabaseAdmin
        .from('trainees')
        .select(traineeSelect)
        .in('email', emailChunk);
      if (scopedTenantId) {
        query = query.eq('tenant_id', scopedTenantId);
      }
      const { data: emailTrainees } = await query;

      for (const t of (emailTrainees || []) as TraineeRecord[]) {
        if (!matchesTenant(t)) continue;
        const key = normalizeEmail(t.email);
        if (key) {
          traineeByEmail.set(key, pickPreferredTrainee(traineeByEmail.get(key), t));
        }
      }
    }

    for (const u of unmappedAfterStage2) {
      const targetEmail = normalizeEmail(u.email);
      let matched = traineeByEmail.get(targetEmail);
      if (!matched) {
        let query = supabaseAdmin
          .from('trainees')
          .select(traineeSelect)
          .ilike('email', targetEmail);
        if (scopedTenantId) {
          query = query.eq('tenant_id', scopedTenantId);
        }
        const { data: ilikeMatches } = await query;
        for (const t of (ilikeMatches || []) as TraineeRecord[]) {
          if (normalizeEmail(t.email) === targetEmail && matchesTenant(t)) {
            matched = pickPreferredTrainee(matched, t);
          }
        }
      }
      if (matched) {
        traineeByUserId.set(u.id, matched);
      }
    }
  }

  return traineeByUserId;
}

/**
 * Resolves display name and avatar for a given list of user IDs with a 5-minute TTL cache
 * keyed cleanly by (tenantId, userId) to avoid any cross-tenant cache bleed.
 */
export async function resolveUserDetails(
  userIds: string[],
  options?: { bypassCache?: boolean; tenantId?: string }
): Promise<Record<string, UserSummary>> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return {};

  const scopedTenantId = isValidUuid(options?.tenantId) ? options!.tenantId : undefined;
  const cacheNamespace = scopedTenantId || 'global';
  const cacheKeyFor = (id: string) => `${cacheNamespace}:${id}`;

  const userMap: Record<string, UserSummary> = {};
  const missingIds: string[] = [];
  const now = Date.now();

  if (options?.bypassCache) {
    missingIds.push(...uniqueIds);
  } else {
    for (const id of uniqueIds) {
      const cached = userDetailsCache.get(cacheKeyFor(id));
      if (cached && cached.expiresAt > now) {
        userMap[id] = cached.value;
      } else {
        if (cached) userDetailsCache.delete(cacheKeyFor(id));
        missingIds.push(id);
      }
    }
  }

  if (missingIds.length === 0) {
    return userMap;
  }

  try {
    const users = await fetchUsersByIds(missingIds);
    if (users.length === 0) return userMap;

    const hasNonTraineeUsers = users.some((u) => u.role !== 'trainee' && u.email);
    const [traineeMap, instructorsResult] = await Promise.all([
      resolveTraineesForUsers(users, scopedTenantId),
      hasNonTraineeUsers
        ? (() => {
            let iq = supabaseAdmin.from('instructors').select('first_name, last_name, email, photo_path, tenant_id');
            if (scopedTenantId) iq = iq.eq('tenant_id', scopedTenantId);
            return iq;
          })()
        : Promise.resolve({ data: [] as InstructorRecord[] }),
    ]);

    const instructorMap = new Map<string, InstructorRecord>();
    for (const inst of ((instructorsResult as any)?.data || []) as Array<
      InstructorRecord & { tenant_id?: string | null }
    >) {
      if (
        scopedTenantId &&
        inst.tenant_id &&
        inst.tenant_id.toLowerCase() !== scopedTenantId.toLowerCase()
      ) {
        continue;
      }
      const key = normalizeEmail(inst.email);
      if (key) instructorMap.set(key, inst);
    }

    for (const u of users) {
      let displayName = u.username || (u.email ? u.email.split('@')[0] : 'User');
      let avatar: string | undefined;

      const trainee = traineeMap.get(u.id);
      if (trainee && trainee.first_name) {
        displayName = `${trainee.first_name} ${trainee.last_name || ''}`.trim();
        avatar = trainee.thumbnail_path || trainee.photo_path || undefined;
      } else {
        const instructor = instructorMap.get(normalizeEmail(u.email));
        if (instructor && instructor.first_name) {
          displayName = `${instructor.first_name} ${instructor.last_name || ''}`.trim();
          avatar = instructor.photo_path || undefined;
        } else if (u.role === 'super_admin') {
          displayName = 'Super Admin';
        } else if (u.role === 'local_admin') {
          displayName = 'Local Admin';
        } else if (u.role === 'staff_training_coordinator') {
          displayName = u.username ? `${u.username} (Coordinator)` : 'Training Coordinator';
        } else if (u.role === 'staff_inventory_manager') {
          displayName = u.username?.startsWith('admin_user_')
            ? `Inventory Staff (#${u.username.slice(-4)})`
            : (u.username || 'Inventory Staff');
        }
      }

      const summary: UserSummary = {
        id: u.id,
        name: displayName || 'User',
        email: u.email,
        role: u.role,
        avatar,
      };
      userMap[u.id] = summary;
      setCachedUserSummary(cacheKeyFor(u.id), summary);
    }
  } catch (error) {
    logger.error('Failed to resolve user details', { error });
  }

  return userMap;
}

const POSTGREST_PAGE_SIZE = 1000;
const PARTICIPANT_CONV_CHUNK_SIZE = 25;

/**
 * Execute a Supabase select query with `.range()` pagination so PostgREST's
 * 1,000-row default response cap never silently truncates conversation participants.
 * Gracefully supports test mocks that omit `.range()`.
 */
async function fetchAllPaginatedRows<T>(
  buildQuery: () => any
): Promise<{ data: T[]; error: any }> {
  const rows: T[] = [];
  let offset = 0;

  while (true) {
    const query = buildQuery();
    const hasRange = typeof query?.range === 'function';
    const { data, error } = hasRange
      ? await query.range(offset, offset + POSTGREST_PAGE_SIZE - 1)
      : await query;

    if (error) {
      return { data: rows, error };
    }

    const batch = (data || []) as T[];
    rows.push(...batch);

    if (!hasRange || batch.length < POSTGREST_PAGE_SIZE) {
      break;
    }
    offset += POSTGREST_PAGE_SIZE;
  }

  return { data: rows, error: null };
}

/**
 * Fetch all `conversation_participants` rows for a list of conversation IDs
 * using small chunks + PostgREST range pagination (zero 1,000-row silent drops).
 */
async function fetchParticipantsForConversations<T = any>(
  conversationIds: string[],
  selectColumns: string
): Promise<{ data: T[]; error: any }> {
  const uniqueIds = Array.from(new Set(conversationIds.filter(Boolean)));
  if (uniqueIds.length === 0) return { data: [], error: null };

  const convChunks = chunkArray(uniqueIds, PARTICIPANT_CONV_CHUNK_SIZE);
  const results = await Promise.all(
    convChunks.map((convChunk) =>
      fetchAllPaginatedRows<T>(() =>
        supabaseAdmin
          .from('conversation_participants')
          .select(selectColumns)
          .in('conversation_id', convChunk)
      )
    )
  );

  const firstErr = results.find((r) => r.error)?.error ?? null;
  if (firstErr) {
    return { data: [], error: firstErr };
  }

  return { data: results.flatMap((r) => r.data), error: null };
}

async function fetchUsersByIds(userIds: string[]): Promise<BasicUserRecord[]> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const rows: BasicUserRecord[] = [];
  for (const idChunk of chunkArray(uniqueIds)) {
    const res = await supabaseAdmin
      .from('users')
      .select('id, email, username, role, deleted_at')
      .in('id', idChunk);

    if (res.error) {
      if (isMissingDeletedAtColumnError(res.error)) {
        const fallback = await supabaseAdmin
          .from('users')
          .select('id, email, username, role')
          .in('id', idChunk);
        if (fallback.error) throw fallback.error;
        if (fallback.data) rows.push(...(fallback.data as BasicUserRecord[]));
        continue;
      }
      throw res.error;
    }

    if (res.data) {
      for (const row of res.data as Array<BasicUserRecord & { deleted_at?: string | null }>) {
        if (!row.deleted_at) {
          rows.push({
            id: row.id,
            email: row.email,
            username: row.username,
            role: row.role,
          });
        }
      }
    }
  }
  return rows;
}

/**
 * Union tenant member user IDs from `users_tenants` (canonical tenant membership table)
 * plus approved trainee links in `trainee_accounts` and `trainees` so legacy trainees
 * without a `users_tenants` row still appear in contacts and Program Group Chats.
 * Note: `users` has no `tenant_id` column in the live Postgres schema.
 */
async function fetchTenantMemberUserIds(tenantId: string): Promise<string[]> {
  const [joinRes, traineeAccRes, directTraineeRes] = await Promise.all([
    fetchAllPaginatedRows<{ user_id: string }>(() =>
      supabaseAdmin
        .from('users_tenants')
        .select('user_id')
        .eq('tenant_id', tenantId)
    ),
    fetchAllPaginatedRows<{ user_id: string | null }>(() =>
      supabaseAdmin
        .from('trainee_accounts')
        .select('user_id')
        .eq('tenant_id', tenantId)
    ).catch(() => ({ data: [] as Array<{ user_id: string | null }>, error: null })),
    fetchAllPaginatedRows<{
      user_id: string | null;
      registration_status?: string | null;
      deleted_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from('trainees')
        .select('user_id, registration_status, deleted_at')
        .eq('tenant_id', tenantId)
    ).catch(() => ({
      data: [] as Array<{
        user_id: string | null;
        registration_status?: string | null;
        deleted_at?: string | null;
      }>,
      error: null,
    })),
  ]);

  if (joinRes.error) throw joinRes.error;

  const memberIds = new Set<string>();
  for (const r of joinRes.data) {
    if (r?.user_id) memberIds.add(r.user_id);
  }
  for (const r of traineeAccRes.data || []) {
    if (r?.user_id) memberIds.add(r.user_id);
  }
  for (const t of directTraineeRes.data || []) {
    if (
      t?.user_id &&
      !t.deleted_at &&
      (!t.registration_status ||
        APPROVED_REGISTRATION_STATUSES.includes(
          t.registration_status as (typeof APPROVED_REGISTRATION_STATUSES)[number]
        ))
    ) {
      memberIds.add(t.user_id);
    }
  }

  return Array.from(memberIds);
}

/**
 * Verify a user belongs to `tenantId` via `users_tenants`, or via an approved
 * trainee link in `trainee_accounts` / `trainees`.
 */
async function isUserInTenant(userId: string, tenantId: string): Promise<boolean> {
  const { data: membership } = await supabaseAdmin
    .from('users_tenants')
    .select('user_id')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  if (membership?.user_id) {
    return true;
  }

  const { data: traineeAcc } = await supabaseAdmin
    .from('trainee_accounts')
    .select('user_id')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  if (traineeAcc?.user_id) {
    return true;
  }

  const { data: traineeRow } = await supabaseAdmin
    .from('trainees')
    .select('user_id, registration_status, deleted_at')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  return Boolean(
    traineeRow?.user_id &&
      !traineeRow.deleted_at &&
      (!traineeRow.registration_status ||
        APPROVED_REGISTRATION_STATUSES.includes(
          traineeRow.registration_status as (typeof APPROVED_REGISTRATION_STATUSES)[number]
        ))
  );
}

/**
 * Batch-resolve enrolled active/approved trainee user IDs for a set of programs in minimal queries.
 */
async function fetchEnrolledTraineeUserIdsByProgram(
  programs: Array<{ id: string; tenant_id: string }>
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  for (const prog of programs) {
    result.set(prog.id, []);
  }
  if (programs.length === 0) return result;

  const programIds = programs.map((p) => p.id);
  const programTenantMap = new Map(
    programs
      .filter((p) => isValidUuid(p.tenant_id))
      .map((p) => [p.id, p.tenant_id])
  );

  // 1. Batch-fetch all non-dropped enrollments across target programs
  const enrollments: Array<{ program_id: string; trainee_id: string }> = [];
  for (const progChunk of chunkArray(programIds)) {
    const { data, error } = await supabaseAdmin
      .from('enrollments')
      .select('program_id, trainee_id')
      .in('program_id', progChunk)
      .in('status', [...ACTIVE_ENROLLMENT_STATUSES]);
    if (error) throw error;
    if (data) enrollments.push(...(data as Array<{ program_id: string; trainee_id: string }>));
  }

  const allTraineeIds = Array.from(
    new Set(enrollments.map((e) => e.trainee_id).filter(Boolean))
  );
  if (allTraineeIds.length === 0) return result;

  // 2. Batch-fetch trainees and trainee_accounts in parallel
  const [traineesList, accountLinks] = await Promise.all([
    (async () => {
      const list: TraineeRecord[] = [];
      for (const idChunk of chunkArray(allTraineeIds)) {
        const { data, error } = await supabaseAdmin
          .from('trainees')
          .select('id, user_id, first_name, last_name, email, registration_status, status, deleted_at, tenant_id')
          .in('id', idChunk);
        if (error) throw error;
        if (data) list.push(...(data as TraineeRecord[]));
      }
      return list;
    })(),
    (async () => {
      const list: Array<{ trainee_id: string; user_id: string }> = [];
      for (const idChunk of chunkArray(allTraineeIds)) {
        const { data, error } = await supabaseAdmin
          .from('trainee_accounts')
          .select('trainee_id, user_id')
          .in('trainee_id', idChunk);
        if (error) throw error;
        if (data) list.push(...(data as Array<{ trainee_id: string; user_id: string }>));
      }
      return list;
    })(),
  ]);

  const traineeById = new Map<string, TraineeRecord>();
  const activeTrainees: TraineeRecord[] = [];
  for (const t of traineesList) {
    if (isActiveApprovedTrainee(t)) {
      traineeById.set(t.id, t);
      activeTrainees.push(t);
    }
  }

  const userIdByTraineeId = new Map<string, string>();
  for (const link of accountLinks) {
    if (link.trainee_id && link.user_id) {
      userIdByTraineeId.set(link.trainee_id, link.user_id);
    }
  }

  const stillMissingEmailLookup: TraineeRecord[] = [];
  for (const t of activeTrainees) {
    if (userIdByTraineeId.has(t.id)) continue;
    if (t.user_id) {
      userIdByTraineeId.set(t.id, t.user_id);
    } else if (normalizeEmail(t.email)) {
      stillMissingEmailLookup.push(t);
    }
  }

  // Stage 3: case-insensitive email fallback for any remaining active trainees
  if (stillMissingEmailLookup.length > 0) {
    const candidateEmails = Array.from(
      new Set(
        stillMissingEmailLookup.flatMap((t) => {
          const raw = String(t.email || '').trim();
          const lower = normalizeEmail(t.email);
          return raw && raw !== lower ? [raw, lower] : [lower];
        })
      )
    );

    const userIdByEmail = new Map<string, string>();
    for (const emailChunk of chunkArray(candidateEmails)) {
      const { data: matchedUsers, error: userErr } = await supabaseAdmin
        .from('users')
        .select('id, email')
        .eq('role', 'trainee')
        .in('email', emailChunk);
      if (userErr) throw userErr;
      for (const u of matchedUsers || []) {
        const key = normalizeEmail(u.email);
        if (key && u.id) userIdByEmail.set(key, u.id);
      }
    }

    for (const t of stillMissingEmailLookup) {
      const matchedId = userIdByEmail.get(normalizeEmail(t.email));
      if (matchedId) {
        userIdByTraineeId.set(t.id, matchedId);
      }
    }
  }

  // Group resolved trainee user IDs per program (enforcing same tenant_id)
  const setsByProgram = new Map<string, Set<string>>();
  for (const enr of enrollments) {
    const trainee = traineeById.get(enr.trainee_id);
    if (!trainee) continue;
    const expectedTenant = programTenantMap.get(enr.program_id);
    if (expectedTenant && trainee.tenant_id && trainee.tenant_id !== expectedTenant) {
      continue;
    }
    const uid = userIdByTraineeId.get(trainee.id);
    if (!uid) continue;
    if (!setsByProgram.has(enr.program_id)) {
      setsByProgram.set(enr.program_id, new Set());
    }
    setsByProgram.get(enr.program_id)!.add(uid);
  }

  for (const [progId, uidSet] of setsByProgram.entries()) {
    result.set(progId, Array.from(uidSet));
  }
  return result;
}

function mapMessageRow(m: any, userDetailsMap: Record<string, UserSummary>) {
  const isDeleted = Boolean(m.is_deleted);
  const isPinned = !isDeleted && Boolean(m.is_pinned);
  const pinnedBy = isPinned ? (m.pinned_by ?? null) : null;
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    senderName: userDetailsMap[m.sender_id]?.name || 'User',
    senderRole: userDetailsMap[m.sender_id]?.role || 'user',
    senderAvatar: userDetailsMap[m.sender_id]?.avatar,
    content: isDeleted ? 'This message was unsent' : m.content,
    attachmentUrl: isDeleted ? null : m.attachment_url,
    attachmentType: isDeleted ? null : m.attachment_type,
    attachmentName: isDeleted ? null : m.attachment_name,
    isDeleted,
    isPinned,
    pinnedAt: isPinned ? (m.pinned_at ?? null) : null,
    pinnedBy,
    pinnedByName: pinnedBy ? (userDetailsMap[pinnedBy]?.name || 'User') : null,
    createdAt: m.created_at,
  };
}

function isMissingPinColumnError(error: any): boolean {
  const code = String(error?.code || '');
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('is_pinned') ||
    msg.includes('pinned_at') ||
    msg.includes('pinned_by')
  );
}

export class MessengerService {
  /**
   * Issue a short-lived (30s) single-use SSE stream ticket bound to authenticated user + tenant.
   * Signed as a stateless HMAC JWT when JWT_SECRET is configured so tickets work reliably
   * across multi-worker / clustered Next.js processes while still blocking same-worker replay.
   */
  static createStreamTicket(userId: string, tenantId: string, role: string): string {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    const now = Date.now();
    const secret = process.env.JWT_SECRET;
    if (secret) {
      const jti = crypto.randomBytes(16).toString('hex');
      return jwt.sign(
        {
          purpose: 'messenger_sse',
          userId,
          tenantId: resolvedTenantId,
          role,
          jti,
        },
        secret,
        { expiresIn: Math.floor(SSE_TICKET_TTL_MS / 1000) }
      );
    }

    // Fallback for environments without JWT_SECRET
    if (sseTicketStore.size > 200) {
      for (const [key, entry] of sseTicketStore.entries()) {
        if (entry.expiresAt <= now) {
          sseTicketStore.delete(key);
        }
      }
    }

    const ticket = crypto.randomBytes(24).toString('hex');
    sseTicketStore.set(ticket, {
      userId,
      tenantId: resolvedTenantId,
      role,
      expiresAt: now + SSE_TICKET_TTL_MS,
    });
    return ticket;
  }

  /**
   * Consume a single-use SSE ticket, rejecting expired, tampered, replayed,
   * soft-deleted, or super_admin sessions.
   */
  static async consumeStreamTicket(ticket: string): Promise<SseTicketEntry | null> {
    if (!ticket || typeof ticket !== 'string' || ticket.length > 1024) {
      return null;
    }

    const consumedJtis =
      globalForMessenger.__bmdcMessengerConsumedTicketJtis ??
      (globalForMessenger.__bmdcMessengerConsumedTicketJtis = new Map<string, number>());

    const now = Date.now();
    if (consumedJtis.size > 500) {
      for (const [jtiKey, expMs] of consumedJtis.entries()) {
        if (expMs <= now) consumedJtis.delete(jtiKey);
      }
    }

    let entry: SseTicketEntry | null = null;

    if (ticket.includes('.')) {
      const secret = process.env.JWT_SECRET;
      if (!secret) return null;
      try {
        const decoded = jwt.verify(ticket, secret) as {
          purpose?: string;
          userId?: string;
          tenantId?: string;
          role?: string;
          jti?: string;
          exp?: number;
        };
        if (
          decoded.purpose !== 'messenger_sse' ||
          !decoded.userId ||
          !decoded.tenantId ||
          !decoded.role ||
          !decoded.jti
        ) {
          return null;
        }
        if (consumedJtis.has(decoded.jti)) {
          return null;
        }
        const expMs = decoded.exp ? decoded.exp * 1000 : now + SSE_TICKET_TTL_MS;
        consumedJtis.set(decoded.jti, expMs);
        entry = {
          userId: decoded.userId,
          tenantId: decoded.tenantId,
          role: decoded.role,
          expiresAt: expMs,
        };
      } catch {
        return null;
      }
    } else if (/^[0-9a-f]{48}$/i.test(ticket)) {
      const stored = sseTicketStore.get(ticket);
      sseTicketStore.delete(ticket);
      if (!stored || stored.expiresAt <= now) {
        return null;
      }
      entry = stored;
    } else {
      return null;
    }

    if (!entry || entry.expiresAt <= now) {
      return null;
    }
    if (entry.role === 'super_admin' || !isValidUuid(entry.tenantId)) {
      return null;
    }
    if (await isUserSoftDeleted(entry.userId)) {
      return null;
    }
    return entry;
  }

  /**
   * Verify user is an active participant inside the same organization tenant
   * and that Super Admins are excluded.
   */
  static async assertConversationAccess(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string
  ): Promise<{
    conversation: any;
    participantRows: Array<{ user_id: string; joined_at?: string; last_read_at?: string }>;
    tenantId: string;
  }> {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    if (!isValidUuid(conversationId)) {
      throw new MessengerError('Invalid conversationId', 400);
    }

    const [convResult, partResult] = await Promise.all([
      supabaseAdmin.from('conversations').select('*').eq('id', conversationId).single(),
      supabaseAdmin
        .from('conversation_participants')
        .select('user_id, joined_at, last_read_at')
        .eq('conversation_id', conversationId),
    ]);

    if (partResult.error) throw partResult.error;
    if (convResult.error || !convResult.data) {
      throw new MessengerError('Conversation not found', 404);
    }

    const conv = convResult.data;
    if (!conv.tenant_id || conv.tenant_id.toLowerCase() !== resolvedTenantId.toLowerCase()) {
      throw new MessengerError('Access denied: Conversation belongs to another organization', 403);
    }

    const participantRows = (partResult.data || []) as Array<{
      user_id: string;
      joined_at?: string;
      last_read_at?: string;
    }>;

    if (!participantRows.some((p) => p.user_id === userId)) {
      throw new MessengerError('Access denied: You are not a participant in this conversation', 403);
    }

    return { conversation: conv, participantRows, tenantId: conv.tenant_id };
  }

  /**
   * Automatically ensure Program Group Chats exist within the caller's tenant, contain valid tenant staff
   * and active non-dropped enrolled trainees, and prune stale/orphaned/super_admin participants.
   * Coalesced in-flight and throttled by a 60s TTL per (tenantId, userId, role).
   */
  static async syncProgramGroupChatsForUser(
    userId: string,
    tenantId: string,
    role: string,
    options?: { force?: boolean }
  ): Promise<void> {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);
    const cacheKey = `${resolvedTenantId}:${userId}:${role}`;

    if (!options?.force) {
      const lastSynced = programGcSyncCache.get(cacheKey);
      if (lastSynced && Date.now() - lastSynced < PROGRAM_GC_SYNC_TTL_MS) {
        return;
      }

      const inFlight = programGcSyncInFlight.get(cacheKey);
      if (inFlight) {
        return inFlight;
      }
    }

    const syncPromise = (async () => {
      try {
        let targetPrograms: Array<{ id: string; name: string; tenant_id: string }> = [];

        if (role === 'trainee') {
          const { data: userRow } = await supabaseAdmin
            .from('users')
            .select('id, email, username, role')
            .eq('id', userId)
            .maybeSingle();

          const traineeMap = userRow
            ? await resolveTraineesForUsers([userRow as BasicUserRecord], resolvedTenantId)
            : new Map<string, TraineeRecord>();
          const trainee = traineeMap.get(userId);

          if (trainee && isActiveApprovedTrainee(trainee)) {
            const { data: enrollments } = await supabaseAdmin
              .from('enrollments')
              .select('program_id')
              .eq('trainee_id', trainee.id)
              .in('status', [...ACTIVE_ENROLLMENT_STATUSES]);

            const programIds = Array.from(
              new Set((enrollments || []).map((e: any) => e.program_id).filter(Boolean))
            );

            if (programIds.length > 0) {
              const progBatches = await Promise.all(
                chunkArray(programIds).map(async (progChunk) => {
                  const { data: programs } = await supabaseAdmin
                    .from('programs')
                    .select('id, name, tenant_id, deleted_at')
                    .eq('tenant_id', resolvedTenantId)
                    .in('id', progChunk);
                  return ((programs || []) as Array<{ id: string; name: string; tenant_id: string; deleted_at?: string | null }>).filter(
                    (p) => !p.deleted_at
                  );
                })
              );
              targetPrograms = progBatches.flat();
            }
          }
        } else {
          const { data: programs } = await supabaseAdmin
            .from('programs')
            .select('id, name, tenant_id, deleted_at')
            .eq('tenant_id', resolvedTenantId);
          targetPrograms = ((programs || []) as Array<{ id: string; name: string; tenant_id: string; deleted_at?: string | null }>).filter(
            (p) => !p.deleted_at
          );
        }

        if (targetPrograms.length === 0) {
          programGcSyncCache.set(cacheKey, Date.now());
          return;
        }

        const uniqueTenantIds = Array.from(
          new Set(targetPrograms.map((p) => p.tenant_id).filter((tid) => isValidUuid(tid)))
        );
        const programIds = targetPrograms.map((p) => p.id);

        // Batch-load tenant staff (excluding super_admin and deleted users), existing GCs, and enrolled trainees
        const [staffEntries, existingGcsResult, enrolledByProgram] = await Promise.all([
          Promise.all(
            uniqueTenantIds.map(async (tid) => {
              const memberIds = await fetchTenantMemberUserIds(tid);
              const memberUsers = await fetchUsersByIds(memberIds);
              const staffIds = memberUsers
                .filter((u) => STAFF_ROLES.includes(u.role as (typeof STAFF_ROLES)[number]))
                .map((u) => u.id);
              return [tid, staffIds] as const;
            })
          ),
          Promise.all(
            chunkArray(programIds).map(async (progChunk) => {
              const { data } = await supabaseAdmin
                .from('conversations')
                .select('id, program_id, tenant_id, title')
                .eq('type', 'program_group')
                .eq('tenant_id', resolvedTenantId)
                .in('program_id', progChunk);
              return data || [];
            })
          ).then((batches) => ({ data: batches.flat() })),
          fetchEnrolledTraineeUserIdsByProgram(targetPrograms),
        ]);

        const staffIdsByTenant = new Map<string, string[]>(staffEntries);

        const convByProgramKey = new Map<string, { id: string; title: string }>();
        for (const c of (existingGcsResult.data || []) as Array<{
          id: string;
          program_id: string;
          tenant_id: string;
          title: string;
        }>) {
          if (c.program_id && isValidUuid(c.tenant_id)) {
            convByProgramKey.set(`${c.tenant_id}:${c.program_id}`, {
              id: c.id,
              title: c.title,
            });
          }
        }

        // Create any missing Program GC rows in parallel
        const missingPrograms = targetPrograms.filter(
          (prog) => isValidUuid(prog.tenant_id) && !convByProgramKey.has(`${prog.tenant_id}:${prog.id}`)
        );
        if (missingPrograms.length > 0) {
          await Promise.all(
            missingPrograms.map(async (prog) => {
              const progTenantId = prog.tenant_id;
              const title = prog.name ? `${prog.name} (Program GC)` : 'Program Group Chat';
              const { data: newConv, error: insertConvErr } = await supabaseAdmin
                .from('conversations')
                .insert({
                  tenant_id: progTenantId,
                  type: 'program_group',
                  program_id: prog.id,
                  title,
                })
                .select('id, title')
                .single();

              if (insertConvErr) {
                const { data: existingConv } = await supabaseAdmin
                  .from('conversations')
                  .select('id, title')
                  .eq('tenant_id', progTenantId)
                  .eq('program_id', prog.id)
                  .eq('type', 'program_group')
                  .maybeSingle();
                if (existingConv) {
                  convByProgramKey.set(`${progTenantId}:${prog.id}`, existingConv);
                }
              } else if (newConv) {
                convByProgramKey.set(`${progTenantId}:${prog.id}`, newConv);
              }
            })
          );
        }

        const resolvedConvs: Array<{
          convId: string;
          progId: string;
          progTenantId: string;
        }> = [];
        for (const prog of targetPrograms) {
          if (!isValidUuid(prog.tenant_id)) continue;
          const conv = convByProgramKey.get(`${prog.tenant_id}:${prog.id}`);
          if (conv) {
            resolvedConvs.push({ convId: conv.id, progId: prog.id, progTenantId: prog.tenant_id });
          }
        }

        if (resolvedConvs.length === 0) {
          programGcSyncCache.set(cacheKey, Date.now());
          return;
        }

        // Batch-fetch existing participants across all resolved Program GCs with pagination
        const allConvIds = resolvedConvs.map((c) => c.convId);
        const { data: allExistingParts, error: existingPartsErr } =
          await fetchParticipantsForConversations<{ conversation_id: string; user_id: string }>(
            allConvIds,
            'conversation_id, user_id'
          );

        if (existingPartsErr) return;

        const existingByConv = new Map<string, Set<string>>();
        for (const p of (allExistingParts || []) as Array<{ conversation_id: string; user_id: string }>) {
          if (!existingByConv.has(p.conversation_id)) {
            existingByConv.set(p.conversation_id, new Set());
          }
          existingByConv.get(p.conversation_id)!.add(p.user_id);
        }

        // Diff, upsert missing members, and prune stale/orphaned/super_admin members concurrently
        await Promise.all(
          resolvedConvs.map(async ({ convId, progId, progTenantId }) => {
            const tenantStaffIds = staffIdsByTenant.get(progTenantId) || [];
            const enrolledTraineeUserIds = enrolledByProgram.get(progId) || [];
            const validMemberSet = new Set<string>([
              ...tenantStaffIds,
              ...enrolledTraineeUserIds,
            ]);

            const existingSet = existingByConv.get(convId) || new Set<string>();
            const missingIds = Array.from(validMemberSet).filter((id) => !existingSet.has(id));
            const staleIds = Array.from(existingSet).filter((id) => !validMemberSet.has(id));

            const ops: Promise<any>[] = [];

            if (missingIds.length > 0) {
              for (const idChunk of chunkArray(missingIds)) {
                ops.push(
                  Promise.resolve(
                    supabaseAdmin.from('conversation_participants').upsert(
                      idChunk.map((uid) => ({ conversation_id: convId, user_id: uid })),
                      { onConflict: 'conversation_id,user_id', ignoreDuplicates: true }
                    )
                  )
                );
              }
            }

            if (staleIds.length > 0) {
              for (const idChunk of chunkArray(staleIds)) {
                ops.push(
                  Promise.resolve(
                    supabaseAdmin
                      .from('conversation_participants')
                      .delete()
                      .eq('conversation_id', convId)
                      .in('user_id', idChunk)
                  )
                );
              }
            }

            if (ops.length > 0) {
              await Promise.all(ops);
            }
          })
        );

        programGcSyncCache.set(cacheKey, Date.now());
      } catch (error) {
        logger.error('Error syncing program group chats', { error, userId });
      } finally {
        programGcSyncInFlight.delete(cacheKey);
      }
    })();

    programGcSyncInFlight.set(cacheKey, syncPromise);
    return syncPromise;
  }

  /**
   * List all conversations for the authenticated non-super-admin user within their tenant
   */
  static async listUserConversations(
    userId: string,
    tenantId: string,
    role: string,
    options?: { forceSync?: boolean }
  ) {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    if (options?.forceSync) {
      userDetailsCache.clear();
    }

    // Run throttled/coalesced Program GC sync first
    await this.syncProgramGroupChatsForUser(userId, resolvedTenantId, role, {
      force: options?.forceSync,
    });

    // Fetch ALL conversations where user is a participant (paginated past PostgREST 1,000-row cap)
    const { data: participations, error: partError } = await fetchAllPaginatedRows<{
      conversation_id: string;
      last_read_at: string | null;
    }>(() =>
      supabaseAdmin
        .from('conversation_participants')
        .select('conversation_id, last_read_at')
        .eq('user_id', userId)
    );

    if (partError || !participations || participations.length === 0) {
      return [];
    }

    const conversationIds = participations.map((p) => p.conversation_id);
    const readMap = new Map(participations.map((p) => [p.conversation_id, p.last_read_at]));

    // Fetch tenant-scoped conversation metadata and paginated participants in parallel
    const convChunks = chunkArray(conversationIds);
    const [convBatches, allParticipantsRes] = await Promise.all([
      Promise.all(
        convChunks.map(async (convChunk) => {
          const { data, error } = await supabaseAdmin
            .from('conversations')
            .select(`
              id,
              tenant_id,
              type,
              program_id,
              title,
              last_message_at,
              created_at
            `)
            .eq('tenant_id', resolvedTenantId)
            .in('id', convChunk)
            .order('last_message_at', { ascending: false });
          return { data: data || [], error };
        })
      ),
      fetchParticipantsForConversations<{
        conversation_id: string;
        user_id: string;
        joined_at?: string;
        last_read_at?: string;
      }>(conversationIds, 'conversation_id, user_id, joined_at, last_read_at'),
    ]);

    if (convBatches.some((b) => b.error)) {
      return [];
    }

    const conversations = convBatches
      .flatMap((b) => b.data)
      .filter(
        (c: any) => c.tenant_id && c.tenant_id.toLowerCase() === resolvedTenantId.toLowerCase()
      )
      .sort((a: any, b: any) => {
        const aTime = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
        const bTime = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
        return bTime - aTime;
      });
    const allParticipants = allParticipantsRes.data;
    const allUserIds = Array.from<string>(new Set(allParticipants.map((p: any) => p.user_id)));
    const userDetailsMap = await resolveUserDetails(allUserIds, {
      bypassCache: options?.forceSync,
      tenantId: resolvedTenantId,
    });

    // Fetch latest message & unread count for each conversation concurrently
    const result = await Promise.all(
      conversations.map(async (conv) => {
        const rawConvParticipants = allParticipants.filter((p) => p.conversation_id === conv.id);
        const convParts = rawConvParticipants
          .map((p) => {
            const details = userDetailsMap[p.user_id];
            if (!details) return null;
            return {
              ...details,
              joinedAt: p.joined_at,
              lastReadAt: p.last_read_at,
            };
          })
          .filter(Boolean) as Array<UserSummary & { joinedAt?: string; lastReadAt?: string }>;

        // Never surface direct conversations involving a super_admin or missing active partner
        if (conv.type === 'direct') {
          const hasSuperAdmin = convParts.some((p) => p.role === 'super_admin');
          if (hasSuperAdmin) {
            return null;
          }
        }

        const lastReadAt = readMap.get(conv.id) || new Date(0).toISOString();

        const [latestMsgRes, unreadRes] = await Promise.all([
          supabaseAdmin
            .from('messages')
            .select('id, sender_id, content, attachment_type, is_deleted, created_at')
            .eq('conversation_id', conv.id)
            .order('created_at', { ascending: false })
            .limit(1),
          supabaseAdmin
            .from('messages')
            .select('id', { count: 'exact', head: true })
            .eq('conversation_id', conv.id)
            .gt('created_at', lastReadAt)
            .neq('sender_id', userId)
            .eq('is_deleted', false),
        ]);

        const latestMsgs = latestMsgRes.data;
        const latestMsg = latestMsgs && latestMsgs.length > 0 ? latestMsgs[0] : null;
        const unreadCount = unreadRes.count || 0;

        let displayTitle = conv.title;
        let otherUser: (UserSummary & { joinedAt?: string; lastReadAt?: string }) | undefined;
        if (conv.type === 'direct') {
          otherUser = convParts.find((p) => p.id !== userId);
          if (!otherUser) {
            return null;
          }
          displayTitle = otherUser.name;
        }

        return {
          id: conv.id,
          type: conv.type,
          title: displayTitle || 'Chat',
          programId: conv.program_id,
          lastMessageAt: conv.last_message_at,
          unreadCount,
          latestMessage: latestMsg
            ? {
                id: latestMsg.id,
                senderId: latestMsg.sender_id,
                senderName: userDetailsMap[latestMsg.sender_id]?.name || 'User',
                content: latestMsg.is_deleted ? 'This message was unsent' : latestMsg.content,
                attachmentType: latestMsg.attachment_type,
                createdAt: latestMsg.created_at,
              }
            : null,
          participants: convParts,
          otherUser,
        };
      })
    );

    return result.filter(Boolean);
  }

  /**
   * Verify user is a participant in their own tenant (non-super-admin) and return conversation tenant_id UUID.
   */
  static async getAuthorizedConversationTenantId(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string
  ): Promise<string> {
    const access = await this.assertConversationAccess(conversationId, userId, tenantId, role);
    return access.tenantId;
  }

  /**
   * Verify user has access to fetch an attachment inside a private conversation.
   */
  static async verifyAttachmentAccess(
    conversationId: string,
    attachmentUrlCandidates: string[],
    userId: string,
    tenantId: string,
    role?: string
  ): Promise<{ tenantId: string; conversationType: string }> {
    const { conversation } = await this.assertConversationAccess(
      conversationId,
      userId,
      tenantId,
      role
    );

    if (attachmentUrlCandidates.length > 0) {
      for (const urlChunk of chunkArray(attachmentUrlCandidates)) {
        const { data: deletedRows } = await supabaseAdmin
          .from('messages')
          .select('id')
          .eq('conversation_id', conversationId)
          .in('attachment_url', urlChunk)
          .eq('is_deleted', true)
          .limit(1);

        if (deletedRows && deletedRows.length > 0) {
          throw new MessengerError('Attachment is no longer available', 404);
        }
      }
    }

    return { tenantId: conversation.tenant_id, conversationType: conversation.type };
  }

  /**
   * Combined fast-path fetch for GET /api/messages/[conversationId]:
   * verifies tenant + membership once, fetches newest messages,
   * resolves user details via tenant-scoped cache, and broadcasts read receipt non-blocking.
   */
  static async getConversationWithMessages(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string,
    limit: number = 60
  ) {
    const { conversation: conv, participantRows, tenantId: convTenantId } =
      await this.assertConversationAccess(conversationId, userId, tenantId, role);

    const [msgResult, pinnedResult] = await Promise.all([
      supabaseAdmin
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(limit),
      supabaseAdmin
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .eq('is_pinned', true)
        .eq('is_deleted', false)
        .order('pinned_at', { ascending: false }),
    ]);

    if (msgResult.error) {
      throw msgResult.error;
    }

    let rawPinnedMessages: any[] = [];
    if (pinnedResult.error) {
      if (isMissingPinColumnError(pinnedResult.error)) {
        logger.warn('Pinned message columns not yet migrated; returning empty pinnedMessages');
      } else {
        throw pinnedResult.error;
      }
    } else {
      rawPinnedMessages = pinnedResult.data || [];
    }

    const rawMessages = [...(msgResult.data || [])].reverse();

    const allUserIds = Array.from<string>(
      new Set([
        ...participantRows.map((p) => p.user_id),
        ...rawMessages.map((m: any) => m.sender_id),
        ...rawMessages.map((m: any) => m.pinned_by).filter(Boolean),
        ...rawPinnedMessages.map((m: any) => m.sender_id),
        ...rawPinnedMessages.map((m: any) => m.pinned_by).filter(Boolean),
      ])
    );
    const userDetailsMap = await resolveUserDetails(allUserIds, { tenantId: convTenantId });

    if (
      conv.type === 'direct' &&
      participantRows.some((p) => userDetailsMap[p.user_id]?.role === 'super_admin')
    ) {
      throw new MessengerError('Messenger is disabled for Super Admin accounts', 403);
    }

    // Non-blocking read receipt update + real-time Seen broadcast
    void this.markAsRead(conversationId, userId, convTenantId, role, {
      emitEvent: true,
      preverifiedRecipients: participantRows.map((p) => p.user_id),
    }).catch((err) => {
      logger.warn('Background markAsRead failed in getConversationWithMessages', {
        conversationId,
        userId,
        err,
      });
    });

    const mappedParticipants = participantRows
      .map((p) => {
        const details = userDetailsMap[p.user_id];
        if (!details) return null;
        return {
          ...details,
          joinedAt: p.joined_at,
          lastReadAt: p.last_read_at,
        };
      })
      .filter(Boolean);

    let displayTitle = conv.title;
    let otherUser: UserSummary | undefined;
    if (conv.type === 'direct') {
      otherUser = mappedParticipants.find((p: any) => p.id !== userId) as UserSummary | undefined;
      if (otherUser) {
        displayTitle = otherUser.name;
      }
    }

    const messages = rawMessages.map((m: any) => mapMessageRow(m, userDetailsMap));
    const pinnedMessages = rawPinnedMessages.map((m: any) => mapMessageRow(m, userDetailsMap));

    return {
      conversation: {
        ...conv,
        title: displayTitle,
        otherUser,
        participants: mappedParticipants,
      },
      messages,
      pinnedMessages,
    };
  }

  /**
   * Get single conversation details with participants
   */
  static async getConversationDetails(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string
  ) {
    const { conversation: conv, participantRows, tenantId: convTenantId } =
      await this.assertConversationAccess(conversationId, userId, tenantId, role);

    const userIds = participantRows.map((p) => p.user_id);
    const userDetailsMap = await resolveUserDetails(userIds, { tenantId: convTenantId });

    if (
      conv.type === 'direct' &&
      participantRows.some((p) => userDetailsMap[p.user_id]?.role === 'super_admin')
    ) {
      throw new MessengerError('Messenger is disabled for Super Admin accounts', 403);
    }

    const mappedParticipants = participantRows
      .map((p) => {
        const details = userDetailsMap[p.user_id];
        if (!details) return null;
        return {
          ...details,
          joinedAt: p.joined_at,
          lastReadAt: p.last_read_at,
        };
      })
      .filter(Boolean);

    let displayTitle = conv.title;
    let otherUser: UserSummary | undefined;
    if (conv.type === 'direct') {
      otherUser = mappedParticipants.find((p: any) => p.id !== userId) as UserSummary | undefined;
      if (otherUser) {
        displayTitle = otherUser.name;
      }
    }

    return {
      ...conv,
      title: displayTitle,
      otherUser,
      participants: mappedParticipants,
    };
  }

  /**
   * Fetch the most recent `limit` messages for a conversation in chronological order and mark as read
   */
  static async getMessages(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string,
    limit: number = 60
  ) {
    const { participantRows, tenantId: convTenantId } = await this.assertConversationAccess(
      conversationId,
      userId,
      tenantId,
      role
    );

    // Query newest `limit` messages descending, then reverse to chronological ascending
    const { data: rawMessages, error } = await supabaseAdmin
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw error;
    }

    const messages = [...(rawMessages || [])].reverse();

    void this.markAsRead(conversationId, userId, convTenantId, role, {
      emitEvent: true,
      preverifiedRecipients: participantRows.map((p) => p.user_id),
    }).catch((err) => {
      logger.warn('Background markAsRead failed in getMessages', { conversationId, userId, err });
    });

    const userIdsToResolve = Array.from<string>(
      new Set([
        ...messages.map((m: any) => m.sender_id),
        ...messages.map((m: any) => m.pinned_by).filter(Boolean),
      ])
    );
    const userDetailsMap = await resolveUserDetails(userIdsToResolve, { tenantId: convTenantId });

    return messages.map((m) => mapMessageRow(m, userDetailsMap));
  }

  /**
   * Fast-path sendMessage:
   * 1. Validates role, tenant, content bounds, attachment ownership, and per-user rate limit.
   * 2. Verifies conversation tenant + participant membership in one parallel batch with cached sender details.
   * 3. For direct conversations, ensures the partner belongs to the same tenant (blocking super_admin / orphans).
   * 4. Emits real-time event scoped to conversation recipients + tenant.
   */
  static async sendMessage(
    conversationId: string,
    senderId: string,
    content: string,
    attachment?: MessageAttachment,
    tenantId?: string,
    role?: string
  ) {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    if (!isValidUuid(conversationId)) {
      throw new MessengerError('Invalid conversationId', 400);
    }

    const trimmedContent = typeof content === 'string' ? content.trim() : '';
    if (trimmedContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
      throw new MessengerError(
        `Message cannot exceed ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
        400
      );
    }

    const sanitizedAttachment = attachment
      ? validateAttachmentForConversation(attachment, conversationId, resolvedTenantId)
      : undefined;

    if (!trimmedContent && !sanitizedAttachment) {
      throw new MessengerError('Message content or attachment is required', 400);
    }

    enforceMessengerRateLimit(senderId, 'send');

    const [partResult, convResult, senderDetailsMap] = await Promise.all([
      supabaseAdmin
        .from('conversation_participants')
        .select('user_id')
        .eq('conversation_id', conversationId),
      supabaseAdmin
        .from('conversations')
        .select('id, tenant_id, type')
        .eq('id', conversationId)
        .single(),
      resolveUserDetails([senderId], { tenantId: resolvedTenantId }),
    ]);

    if (partResult.error) throw partResult.error;
    if (convResult.error || !convResult.data) {
      throw new MessengerError('Conversation not found', 404);
    }

    const conv = convResult.data;
    if (!conv.tenant_id || conv.tenant_id.toLowerCase() !== resolvedTenantId.toLowerCase()) {
      throw new MessengerError('Access denied: Conversation belongs to another organization', 403);
    }

    const recipientUserIds = (partResult.data || []).map((p: any) => p.user_id).filter(Boolean);
    if (!recipientUserIds.includes(senderId)) {
      throw new MessengerError('Access denied: Sender is not a participant', 403);
    }

    // For private 1-on-1 DMs, confirm the other user still belongs to this tenant (blocks super_admin & orphans)
    if (conv.type === 'direct') {
      const otherParticipantIds = recipientUserIds.filter((uid: string) => uid !== senderId);
      for (const otherId of otherParticipantIds) {
        const cachedPartner = userDetailsCache.get(`${resolvedTenantId}:${otherId}`)?.value;
        if (cachedPartner?.role === 'super_admin') {
          throw new MessengerError('Messenger is disabled for Super Admin accounts', 403);
        }
        const partnerActive = await isUserInTenant(otherId, resolvedTenantId);
        if (!partnerActive) {
          throw new MessengerError('Access denied: Conversation partner is not available', 403);
        }
      }
    }

    const { data: message, error } = await supabaseAdmin
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_id: senderId,
        content: trimmedContent,
        attachment_url: sanitizedAttachment?.url || null,
        attachment_type: sanitizedAttachment?.type || null,
        attachment_name: sanitizedAttachment?.name || null,
      })
      .select('*')
      .single();

    if (error || !message) {
      throw error || new Error('Failed to create message');
    }

    // Update sender's own read cursor non-blocking without spamming SSE
    void this.markAsRead(conversationId, senderId, resolvedTenantId, role, {
      emitEvent: false,
      preverifiedRecipients: recipientUserIds,
    }).catch((err) => {
      logger.warn('Background markAsRead failed after sendMessage', {
        conversationId,
        senderId,
        err,
      });
    });

    const messagePayload = mapMessageRow(message, senderDetailsMap);

    messengerEvents.emit('new_message', {
      conversationId,
      tenantId: resolvedTenantId,
      message: messagePayload,
      recipients: recipientUserIds,
    });

    // Schedule privacy-safe Web Push for offline/background PWA recipients via Next.js after()
    // (never exposes raw private message content on device lock screens or push relays)
    const pushRecipientIds = recipientUserIds.filter((uid: string) => uid !== senderId);
    if (pushRecipientIds.length > 0) {
      scheduleBackgroundPush(
        () =>
          sendPushNotificationToTargets(
            resolvedTenantId,
            { userIds: pushRecipientIds },
            {
              title: `New message from ${messagePayload.senderName}`,
              body: sanitizedAttachment
                ? 'Sent you an attachment — open Messenger to view'
                : 'Open BMDC Messenger to read your message',
              tag: `messenger-${conversationId}`,
              url: `/messages?conversation=${encodeURIComponent(conversationId)}`,
              data: {
                type: 'messenger',
                conversationId,
              },
            }
          ),
        { conversationId, source: 'messenger' }
      );
    }

    return messagePayload;
  }

  /**
   * Soft-unsend a message within 15 minutes and remove private attachment bytes from disk.
   */
  static async unsendMessage(
    conversationId: string,
    messageId: string,
    userId: string,
    tenantId: string,
    role?: string
  ) {
    if (!messageId || typeof messageId !== 'string' || messageId.length > 128) {
      throw new MessengerError('Invalid messageId', 400);
    }

    const { participantRows, tenantId: convTenantId } = await this.assertConversationAccess(
      conversationId,
      userId,
      tenantId,
      role
    );

    const { data: message } = await supabaseAdmin
      .from('messages')
      .select('id, sender_id, created_at, is_deleted, attachment_url')
      .eq('id', messageId)
      .eq('conversation_id', conversationId)
      .single();

    if (!message) {
      throw new MessengerError('Message not found', 404);
    }

    if (message.sender_id !== userId) {
      throw new MessengerError('Only the sender can unsend this message', 403);
    }

    if (message.is_deleted) {
      return { success: true, messageId };
    }

    const ageMs = Date.now() - new Date(message.created_at).getTime();
    const fifteenMinutesMs = 15 * 60 * 1000;
    if (ageMs > fifteenMinutesMs) {
      throw new MessengerError('Messages can only be unsent within 15 minutes of sending', 400);
    }

    await supabaseAdmin
      .from('messages')
      .update({
        is_deleted: true,
        deleted_at: new Date().toISOString(),
        content: 'This message was unsent',
        attachment_url: null,
        attachment_type: null,
        attachment_name: null,
        is_pinned: false,
        pinned_at: null,
        pinned_by: null,
      })
      .eq('id', messageId);

    // Best-effort cleanup of private attachment bytes on unsend
    const privatePrefix = `/api/messages/${conversationId}/attachments/`;
    if (typeof message.attachment_url === 'string' && message.attachment_url.startsWith(privatePrefix)) {
      const filename = message.attachment_url.slice(privatePrefix.length);
      try {
        const absPath = getPrivateAttachmentAbsolutePath(convTenantId, conversationId, filename);
        void fs.unlink(absPath).catch(() => {});
      } catch {
        // Ignore invalid legacy path
      }
    }

    const recipientUserIds = participantRows.map((p) => p.user_id);

    messengerEvents.emit('message_unsend', {
      conversationId,
      tenantId: convTenantId,
      messageId,
      recipients: recipientUserIds,
    });

    return { success: true, messageId };
  }

  /**
   * Pin or unpin a message within a conversation and broadcast via SSE.
   * - Direct conversations: any active participant (excluding super_admin) may pin/unpin.
   * - Program Group Chats: only staff / administrators may pin/unpin.
   */
  static async setMessagePinned(
    conversationId: string,
    messageId: string,
    pinned: boolean,
    userId: string,
    tenantId: string,
    role?: string
  ) {
    if (!messageId || typeof messageId !== 'string' || messageId.length > 128) {
      throw new MessengerError('Invalid messageId', 400);
    }

    const { conversation, participantRows, tenantId: convTenantId } =
      await this.assertConversationAccess(conversationId, userId, tenantId, role);

    const isStaff = Boolean(role && (STAFF_ROLES as readonly string[]).includes(role));
    if (conversation.type === 'program_group' && !isStaff) {
      throw new MessengerError(
        'Only staff or administrators can pin messages in a Program Group Chat',
        403
      );
    }

    const { data: message, error: fetchError } = await supabaseAdmin
      .from('messages')
      .select('*')
      .eq('id', messageId)
      .eq('conversation_id', conversationId)
      .single();

    if (fetchError || !message) {
      throw new MessengerError('Message not found', 404);
    }

    if (message.is_deleted) {
      throw new MessengerError('Cannot pin or unpin an unsent message', 400);
    }

    let updatedRow = message;
    if (Boolean(message.is_pinned) !== Boolean(pinned)) {
      const patch = pinned
        ? { is_pinned: true, pinned_at: new Date().toISOString(), pinned_by: userId }
        : { is_pinned: false, pinned_at: null, pinned_by: null };

      const { data: savedRow, error: updateError } = await supabaseAdmin
        .from('messages')
        .update(patch)
        .eq('id', messageId)
        .eq('conversation_id', conversationId)
        .select('*')
        .single();

      if (updateError) {
        if (isMissingPinColumnError(updateError)) {
          throw new MessengerError(
            'Message pinning requires database migration 021 to be applied',
            503
          );
        }
        throw updateError;
      }
      if (savedRow) {
        updatedRow = savedRow;
      } else {
        updatedRow = { ...message, ...patch };
      }
    }

    const userIdsToResolve = Array.from<string>(
      new Set([updatedRow.sender_id, updatedRow.pinned_by].filter(Boolean))
    );
    const userDetailsMap = await resolveUserDetails(userIdsToResolve, { tenantId: convTenantId });
    const mappedMessage = mapMessageRow(updatedRow, userDetailsMap);

    messengerEvents.emit('message_pin', {
      conversationId,
      tenantId: convTenantId,
      messageId,
      isPinned: mappedMessage.isPinned,
      message: mappedMessage,
      recipients: participantRows.map((p) => p.user_id),
    });

    return { success: true, message: mappedMessage };
  }

  /**
   * Mark conversation as read for this user (tenant + participant verified)
   * and emit a real-time `conversation_read` SSE event for Seen receipts.
   */
  static async markAsRead(
    conversationId: string,
    userId: string,
    tenantId: string,
    role?: string,
    options?: { emitEvent?: boolean; preverifiedRecipients?: string[] }
  ): Promise<{ conversationId: string; userId: string; lastReadAt: string }> {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    let recipients = options?.preverifiedRecipients;
    let convTenantId = resolvedTenantId;

    if (!recipients) {
      const access = await this.assertConversationAccess(conversationId, userId, resolvedTenantId, role);
      recipients = access.participantRows.map((p) => p.user_id);
      convTenantId = access.tenantId;
    }

    const readAt = new Date().toISOString();
    const { error } = await supabaseAdmin
      .from('conversation_participants')
      .update({ last_read_at: readAt })
      .eq('conversation_id', conversationId)
      .eq('user_id', userId);

    if (error) throw error;

    if (options?.emitEvent !== false) {
      messengerEvents.emit('conversation_read', {
        conversationId,
        tenantId: convTenantId,
        userId,
        lastReadAt: readAt,
        recipients,
      });
    }

    return { conversationId, userId, lastReadAt: readAt };
  }

  /**
   * Find or create a 1-on-1 direct conversation between two users
   * enforcing strict tenant isolation, active account status, and complete Super Admin exclusion.
   */
  static async getOrCreateDirectConversation(
    userAId: string,
    userBId: string,
    tenantId: string,
    actorRole?: string
  ) {
    assertNotSuperAdmin(actorRole);
    const resolvedActorTenantId = requireMessengerTenantId(tenantId);

    if (!isValidUuid(userBId)) {
      throw new MessengerError('Invalid recipientId', 400);
    }

    if (userAId === userBId) {
      throw new MessengerError('Cannot start a direct conversation with yourself', 400);
    }

    enforceMessengerRateLimit(userAId, 'create_dm');

    const [recipientRows, actorRows, actorTenantsRes, recipientTenantsRes, convsARes] =
      await Promise.all([
        fetchUsersByIds([userBId]),
        fetchUsersByIds([userAId]),
        supabaseAdmin
          .from('users_tenants')
          .select('tenant_id')
          .eq('user_id', userAId)
          .eq('tenant_id', resolvedActorTenantId),
        supabaseAdmin
          .from('users_tenants')
          .select('tenant_id, is_primary')
          .eq('user_id', userBId),
        supabaseAdmin
          .from('conversation_participants')
          .select('conversation_id')
          .eq('user_id', userAId),
      ]);

    const actor = actorRows[0];
    if (!actor) {
      throw new MessengerError('Sender account not available for messaging', 403);
    }
    const effectiveActorRole = actorRole || actor.role;
    assertNotSuperAdmin(effectiveActorRole);
    assertNotSuperAdmin(actor.role);

    const actorInTenant =
      (actorTenantsRes.data || []).some(
        (t: any) => t.tenant_id?.toLowerCase() === resolvedActorTenantId.toLowerCase()
      ) || (await isUserInTenant(userAId, resolvedActorTenantId));
    if (!actorInTenant) {
      throw new MessengerError('Cannot start a conversation outside your organization', 403);
    }

    const recipient = recipientRows[0];
    if (!recipient) {
      // Distinguish deleted vs non-existent user cleanly without leaking cross-tenant details
      const { data: rawRecipient } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('id', userBId)
        .maybeSingle();
      if (rawRecipient) {
        throw new MessengerError('Recipient account is not active for messaging', 403);
      }
      throw new MessengerError('Recipient not found', 404);
    }

    if (recipient.role === 'super_admin') {
      throw new MessengerError('Super Admin accounts cannot be messaged', 403);
    }

    // Role policy: trainees may only DM staff & local administrators
    if (effectiveActorRole === 'trainee' && recipient.role === 'trainee') {
      throw new MessengerError(
        'Trainees can only send direct messages to staff and administrators',
        403
      );
    }

    const recipientTenantList = (recipientTenantsRes.data || []) as Array<{
      tenant_id: string;
      is_primary?: boolean;
    }>;

    const inSameTenant =
      recipientTenantList.some(
        (t) => t.tenant_id?.toLowerCase() === resolvedActorTenantId.toLowerCase()
      ) || (await isUserInTenant(userBId, resolvedActorTenantId));
    if (!inSameTenant) {
      throw new MessengerError('Cannot start a conversation with a user outside your organization', 403);
    }

    // If recipient is a trainee, verify active & approved trainee status inside the same tenant
    if (recipient.role === 'trainee') {
      const traineeMap = await resolveTraineesForUsers(
        [recipient as BasicUserRecord],
        resolvedActorTenantId
      );
      const recipientTrainee = traineeMap.get(recipient.id);
      if (!isActiveApprovedTrainee(recipientTrainee)) {
        throw new MessengerError('This trainee account is not active for messaging', 403);
      }
    }

    // Check shared conversations strictly within resolvedActorTenantId for an existing 'direct' conversation
    const convsA = convsARes.data;
    if (convsA && convsA.length > 0) {
      const convIdsA = convsA.map((c) => c.conversation_id);
      const commonPartBatches = await Promise.all(
        chunkArray(convIdsA).map(async (convChunk) => {
          const { data } = await supabaseAdmin
            .from('conversation_participants')
            .select('conversation_id')
            .eq('user_id', userBId)
            .in('conversation_id', convChunk);
          return data || [];
        })
      );
      const commonParts = commonPartBatches.flat();

      if (commonParts.length > 0) {
        const commonConvIds = commonParts.map((p) => p.conversation_id);
        const existingConvBatches = await Promise.all(
          chunkArray(commonConvIds).map(async (convChunk) => {
            const { data } = await supabaseAdmin
              .from('conversations')
              .select('id, last_message_at')
              .eq('tenant_id', resolvedActorTenantId)
              .in('id', convChunk)
              .eq('type', 'direct')
              .order('last_message_at', { ascending: false })
              .limit(1);
            return data || [];
          })
        );
        const existingConv = existingConvBatches
          .flat()
          .sort((a: any, b: any) => {
            const aTime = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
            const bTime = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
            return bTime - aTime;
          })[0];

        if (existingConv) {
          return existingConv.id;
        }
      }
    }

    const { data: newConv, error } = await supabaseAdmin
      .from('conversations')
      .insert({
        tenant_id: resolvedActorTenantId,
        type: 'direct',
      })
      .select('id')
      .single();

    if (error || !newConv) {
      throw error || new Error('Failed to create direct conversation');
    }

    const { error: partInsertErr } = await supabaseAdmin.from('conversation_participants').insert([
      { conversation_id: newConv.id, user_id: userAId },
      { conversation_id: newConv.id, user_id: userBId },
    ]);

    if (partInsertErr) {
      await supabaseAdmin.from('conversations').delete().eq('id', newConv.id);
      throw partInsertErr;
    }

    return newConv.id;
  }

  /**
   * Get list of contacts user is authorized to DM within their tenant:
   * - Trainees: tenant staff & local admins only (zero other trainees, zero super_admin)
   * - Tenant Staff / Local Admin: tenant staff, local admins & active approved tenant trainees (zero super_admin)
   * - Super Admin: blocked (403)
   */
  static async getAvailableContacts(userId: string, tenantId: string, role: string) {
    assertNotSuperAdmin(role);
    const resolvedTenantId = requireMessengerTenantId(tenantId);

    const tenantMemberIds = await fetchTenantMemberUserIds(resolvedTenantId);
    const tenantUsers = await fetchUsersByIds(tenantMemberIds);

    const candidateMap = new Map<string, BasicUserRecord>();
    for (const u of tenantUsers) {
      if (u.id && u.id !== userId && u.role !== 'super_admin') {
        candidateMap.set(u.id, u);
      }
    }

    const candidates = Array.from(candidateMap.values());
    let allowedUsers: BasicUserRecord[] = [];

    if (role === 'trainee') {
      allowedUsers = candidates.filter((u) =>
        STAFF_ROLES.includes(u.role as (typeof STAFF_ROLES)[number])
      );
    } else {
      const traineeMap = await resolveTraineesForUsers(candidates, resolvedTenantId);
      allowedUsers = candidates.filter((u) => {
        if (u.role === 'trainee') {
          return isActiveApprovedTrainee(traineeMap.get(u.id));
        }
        return STAFF_ROLES.includes(u.role as (typeof STAFF_ROLES)[number]);
      });
    }

    const userIds = allowedUsers.map((u) => u.id);
    const details = await resolveUserDetails(userIds, { tenantId: resolvedTenantId });
    const contactList = Object.values(details);

    // Sort contacts: staff & local admins first, then alphabetical by display name
    return contactList.sort((a, b) => {
      const aIsStaff = a.role !== 'trainee';
      const bIsStaff = b.role !== 'trainee';
      if (aIsStaff && !bIsStaff) return -1;
      if (!aIsStaff && bIsStaff) return 1;
      return (a.name || '').localeCompare(b.name || '');
    });
  }
}
