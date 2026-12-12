import { NextRequest, NextResponse } from 'next/server';
import { sessionService } from '@/services/sessionService';
import { requireRoleAsync } from '@/middleware/auth';
import { successResponse, notFoundResponse, noContentResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { activityLogService } from '@/services/activityLogService';
import { notifyScheduleChange } from '@/services/notificationService';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { logger } from '@/utils/logger';
import { handleOptionsRequest } from '@/middleware/cors';
import { z } from 'zod';

const updateSessionSchema = z.object({ title: z.string().min(1).max(255).optional(),
  description: z.string().optional(),
  session_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  start_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  end_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  location: z.string().max(255).optional(),
  session_type: z.enum(['lecture', 'lab', 'workshop', 'exam', 'seminar', 'field_trip']).optional(),
  status: z.enum(['scheduled', 'completed', 'cancelled', 'postponed']).optional(),
  reason: z.string().max(500).optional(), });

// OPTIONS /api/sessions/:id

export async function OPTIONS(request: NextRequest) { return handleOptionsRequest(request); }

// GET /api/sessions/:id

export const GET = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const authResult = await requireRoleAsync(request, ['local_admin', 'staff_training_coordinator']);
    if ('error' in authResult) return authResult.error as NextResponse;

    const { id } = await params;
    const session = await sessionService.getSessionById(id);

    if (!session) { return notFoundResponse('Session not found'); }

    return successResponse(session); }
);

// PUT /api/sessions/:id

export const PUT = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const { id } = await params;
    const authResult = await requireRoleAsync(request, ['local_admin', 'staff_training_coordinator']);
    if ('error' in authResult) return authResult.error as NextResponse;

    const body = await request.json();
    const { reason, ...validatedData } = updateSessionSchema.parse(body);

    const existingSession = await sessionService.getSessionById(id).catch(() => null);
    if (!existingSession) {
      return notFoundResponse('Session not found');
    }

    const session = await sessionService.updateSession(id, validatedData);

    const previousStatus = existingSession.status;
    const nextStatus = validatedData.status ?? session?.status;
    const isCancelOrPostponeTransition =
      (nextStatus === 'cancelled' && previousStatus !== 'cancelled') ||
      (nextStatus === 'postponed' && previousStatus !== 'postponed');

    let notificationTriggered = false;
    if (isCancelOrPostponeTransition) {
      const tenantId =
        session?.tenant_id ||
        existingSession?.tenant_id ||
        existingSession?.program?.tenant_id ||
        authResult.user.tenantId;
      const programId = session?.program_id || existingSession.program_id;
      const programName = existingSession?.program?.name || 'Training Program';
      const sessionTitle = session?.title || existingSession.title || 'Training Session';
      const sessionDate = session?.session_date || existingSession.session_date || '';
      const startTime = (session?.start_time || existingSession.start_time || '').slice(0, 5);
      const endTime = (session?.end_time || existingSession.end_time || '').slice(0, 5);
      const statusVerb = nextStatus === 'cancelled' ? 'cancelled' : 'postponed';
      const statusLabel = nextStatus === 'cancelled' ? 'Session Cancelled' : 'Session Postponed';
      const timeRange = startTime && endTime ? ` (${startTime}–${endTime})` : '';
      const reasonSuffix = reason?.trim() ? ` Reason: ${reason.trim()}` : '';
      const changeDescription = `Session "${sessionTitle}" on ${sessionDate}${timeRange} has been ${statusVerb}.${reasonSuffix}`;

      if (tenantId && programId) {
        try {
          await notifyScheduleChange({
            tenantId,
            programId,
            programName,
            changeDescription,
          });
          notificationTriggered = true;
        } catch (notifyErr) {
          logger.warn('[SESSION_UPDATE] Failed to dispatch schedule change notification', {
            sessionId: id,
            programId,
            error: String(notifyErr),
          });
        }

        // Persist an in-app announcement so trainees and reviewers see the cancellation/postponement in the UI
        try {
          const nowIso = new Date().toISOString();
          await supabaseAdmin.from('announcements').insert({
            title: `${statusLabel}: ${programName}`,
            body: changeDescription,
            media_url: null,
            media_type: 'none',
            is_published: true,
            expires_at: null,
            tenant_id: tenantId === 'platform' ? null : tenantId,
            created_by: authResult.user.userId || null,
            created_at: nowIso,
            updated_at: nowIso,
          });
        } catch (announceErr) {
          logger.warn('[SESSION_UPDATE] Failed to persist schedule change announcement', {
            sessionId: id,
            error: String(announceErr),
          });
        }
      }
    }

    await activityLogService.logAction(
      authResult.user.userId,
      'update',
      'session',
      id,
      {
        ...validatedData,
        ...(reason?.trim() ? { reason: reason.trim() } : {}),
        ...(notificationTriggered ? { notificationTriggered: true } : {}),
      }
    );

    return successResponse(
      { ...session, notificationTriggered },
      notificationTriggered
        ? `Session updated and trainees notified of ${nextStatus} status`
        : 'Session updated successfully'
    ); }
);

// DELETE /api/sessions/:id

export const DELETE = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const { id } = await params;
    const authResult = await requireRoleAsync(request, ['local_admin']);
    if ('error' in authResult) return authResult.error as NextResponse;

    await sessionService.deleteSession(id);

    await activityLogService.logAction(
      authResult.user.userId,
      'delete',
      'session',
      id
    );

    return noContentResponse(); }
);
