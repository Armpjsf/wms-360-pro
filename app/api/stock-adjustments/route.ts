import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { authOptions } from '@/lib/auth';
import { resolveSpreadsheetId } from '@/lib/googleSheets';
import {
  ADJ_REASONS,
  ADJ_STATUS,
  addAdjustments,
  decideAdjustments,
  getAdjustments,
  updateAdjustmentDetails,
} from '@/lib/stockAdjustments';

export const dynamic = 'force-dynamic';

const APPROVER_ROLES = ['admin', 'super admin'];

type SessionUser = { name?: string; role?: string; username?: string; allowedBranches?: string[] };

async function getUser(): Promise<SessionUser | null> {
  // @ts-ignore
  const session = await getServerSession(authOptions);
  return (session?.user as SessionUser) || null;
}

const userName = (u: SessionUser) => String(u.username || u.name || 'unknown');
const isApprover = (u: SessionUser) => APPROVER_ROLES.includes(String(u.role || '').toLowerCase());
const isSuperAdmin = (u: SessionUser) => String(u.role || '').toLowerCase() === 'super admin';

function canAccessBranch(u: SessionUser, branchId: string) {
  const allowed = u.allowedBranches;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.includes('*')) return true;
  const b = (branchId || 'hq').toLowerCase();
  return allowed.some((x) => String(x).toLowerCase() === b);
}

async function branchSheet(branchId: string) {
  return resolveSpreadsheetId(branchId || 'hq', 'inventory');
}

// GET /api/stock-adjustments?branchId=hq&status=รอดำเนินการ
export async function GET(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(req.url);
  const branchId = searchParams.get('branchId') || 'hq';
  if (!canAccessBranch(user, branchId)) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });
  }
  const status = searchParams.get('status');

  try {
    const list = await getAdjustments(await branchSheet(branchId));
    const filtered = status ? list.filter((a) => a.status === status) : list;
    filtered.sort((a, b) => b.rowNumber - a.rowNumber); // ล่าสุดก่อน
    return NextResponse.json({ items: filtered, canApprove: isApprover(user) });
  } catch (e) {
    console.error('[stock-adjustments] GET failed', e);
    return NextResponse.json({ error: 'Failed to fetch adjustments' }, { status: 500 });
  }
}

// POST — ขอปรับยอดแบบ manual: { branchId, items: [{ product_name, qty, location?, reason, notes }] }
export async function POST(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (String(user.role || '').toLowerCase() === 'viewer') {
    return NextResponse.json({ error: 'Viewer สร้างรายการปรับยอดไม่ได้' }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const branchId = String(body.branchId || 'hq');
  if (!canAccessBranch(user, branchId)) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });
  }
  const items: any[] = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0 || items.length > 500) {
    return NextResponse.json({ error: 'จำนวนรายการต้องอยู่ระหว่าง 1–500' }, { status: 400 });
  }

  const parsed = [];
  for (const it of items) {
    const name = String(it.product_name || '').trim();
    const qty = Number(it.qty);
    const reason = String(it.reason || '');
    if (!name || !Number.isFinite(qty) || qty === 0) {
      return NextResponse.json({ error: `ข้อมูลไม่ครบหรือจำนวนเป็น 0: ${name || '(ไม่มีชื่อสินค้า)'}` }, { status: 400 });
    }
    if (!(ADJ_REASONS as readonly string[]).includes(reason)) {
      return NextResponse.json({ error: `เหตุผลไม่ถูกต้อง: ${reason}` }, { status: 400 });
    }
    // Manual ADJ ต้องมีหมายเหตุอธิบายเสมอ — ไม่งั้นตรวจสอบย้อนหลังไม่ได้
    if (!String(it.notes || '').trim()) {
      return NextResponse.json({ error: `ต้องระบุหมายเหตุ: ${name}` }, { status: 400 });
    }
    parsed.push({
      product_name: name,
      qty,
      location: it.location,
      reason,
      source: 'MANUAL' as const,
      requested_by: userName(user),
      notes: String(it.notes).trim(),
    });
  }

  try {
    const created = await addAdjustments(await branchSheet(branchId), parsed);
    await audit(user, 'CREATE', `Requested ${created.length} stock adjustment(s) [${branchId}]`, { ids: created.map((c) => c.id) });
    return NextResponse.json({ created });
  } catch (e) {
    console.error('[stock-adjustments] POST failed', e);
    return NextResponse.json({ error: 'Failed to create adjustments' }, { status: 500 });
  }
}

// PATCH — อนุมัติ/ปฏิเสธ: { branchId, ids: string[], action: 'approve' | 'reject' }
export async function PATCH(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isApprover(user)) {
    return NextResponse.json({ error: 'เฉพาะ Admin ขึ้นไปที่อนุมัติการปรับยอดได้' }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const branchId = String(body.branchId || 'hq');
  if (!canAccessBranch(user, branchId)) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });
  }
  const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
  if (ids.length === 0 || ids.length > 500) {
    return NextResponse.json({ error: 'จำนวนรายการต้องอยู่ระหว่าง 1–500' }, { status: 400 });
  }
  const decision =
    body.action === 'approve' ? ADJ_STATUS.APPROVED : body.action === 'reject' ? ADJ_STATUS.REJECTED : null;
  if (!decision) return NextResponse.json({ error: 'action ต้องเป็น approve หรือ reject' }, { status: 400 });

  try {
    const results = await decideAdjustments(await branchSheet(branchId), ids, decision, userName(user), {
      // แยกหน้าที่คนขอ/คนอนุมัติ ยกเว้น Super Admin (ร้านเล็กที่มีคนเดียว)
      allowSelfApprove: isSuperAdmin(user),
    });
    const ok = results.filter((r) => r.ok);
    if (ok.length) {
      await audit(
        user,
        'UPDATE',
        `${decision} ${ok.length} stock adjustment(s) [${branchId}]`,
        { items: ok.map((r) => ({ id: r.id, product: r.adjustment?.product_name, qty: r.adjustment?.qty })) },
      );
    }
    return NextResponse.json({ results, updated: ok.length, failed: results.length - ok.length });
  } catch (e) {
    console.error('[stock-adjustments] PATCH failed', e);
    return NextResponse.json({ error: 'Failed to update adjustments' }, { status: 500 });
  }
}

// PUT — แก้เหตุผล/เลขอ้างอิงก่อนอนุมัติ: { branchId, id, reason?, ref_doc? }
export async function PUT(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isApprover(user)) {
    return NextResponse.json({ error: 'เฉพาะ Admin ขึ้นไปที่แก้รายการปรับยอดได้' }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const branchId = String(body.branchId || 'hq');
  if (!canAccessBranch(user, branchId)) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });
  }
  const id = String(body.id || '').trim();
  if (!id) return NextResponse.json({ error: 'ต้องระบุ id' }, { status: 400 });
  const patch: { reason?: string; ref_doc?: string; reason_detail?: string } = {};
  if (body.reason !== undefined) patch.reason = String(body.reason);
  if (body.ref_doc !== undefined) patch.ref_doc = String(body.ref_doc).slice(0, 100);
  if (body.reason_detail !== undefined) patch.reason_detail = String(body.reason_detail).slice(0, 300);
  if (patch.reason === undefined && patch.ref_doc === undefined && patch.reason_detail === undefined) {
    return NextResponse.json({ error: 'ไม่มีข้อมูลที่จะแก้' }, { status: 400 });
  }

  try {
    const updated = await updateAdjustmentDetails(await branchSheet(branchId), id, patch);
    await audit(user, 'UPDATE', `Edited stock adjustment ${id} [${branchId}]`, { id, ...patch });
    return NextResponse.json({ item: updated });
  } catch (e: any) {
    const msg = String(e?.message || 'Failed to update adjustment');
    const clientError = /ไม่พบ|แก้ไขไม่ได้|ไม่ถูกต้อง/.test(msg);
    if (!clientError) console.error('[stock-adjustments] PUT failed', e);
    return NextResponse.json({ error: msg }, { status: clientError ? 400 : 500 });
  }
}

async function audit(user: SessionUser, action: 'CREATE' | 'UPDATE', description: string, newValues: any) {
  try {
    const { logAction } = await import('@/lib/auditTrail');
    await logAction({
      userId: userName(user),
      userName: userName(user),
      action,
      module: 'StockAdjustment',
      description,
      newValues,
    });
  } catch (err) {
    console.warn('[stock-adjustments] audit log failed', err);
  }
}
