import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { authOptions } from '@/lib/auth';
import {
  addCycleCountEntry,
  getProductsUncached,
  resolveSpreadsheetId,
} from '@/lib/googleSheets';
import { readExtraRows } from '@/lib/extraLocations';
import { getReservation } from '@/lib/pickReservation';
import { addAdjustments, ADJ_STATUS, bangkokToday, getAdjustments } from '@/lib/stockAdjustments';

export const dynamic = 'force-dynamic';

/**
 * Spot count ตอนหยิบของ (ปุ่ม "ของไม่ตรง" ในหน้า mobile/jobs)
 *
 * พนักงานนับของ "ก่อนหยิบงานนี้" รวมทุกช่องเก็บของ SKU นั้น แล้วระบบเทียบกับ
 *   expectedShelf = ยอดระบบ + ของที่ตัด OUT แล้วแต่ยังไม่หยิบ (งาน "กำลังดำเนินการ" รวมงานนี้)
 * ผลต่าง ≠ 0 → สร้าง ADJ "รอดำเนินการ" เหตุผล FOUND_AT_PICK อ้างเลขงานที่ทำให้เจอ
 *
 * ไม่แก้ OUT ของออเดอร์ให้อัตโนมัติ (กระทบบิลลูกค้า) — แจ้งให้แอดมินไปแก้ที่ edit-items เอง
 */

type SessionUser = { name?: string; username?: string; role?: string; allowedBranches?: string[] };

async function getUser(): Promise<SessionUser | null> {
  // @ts-ignore
  const session = await getServerSession(authOptions);
  return (session?.user as SessionUser) || null;
}

const userName = (u: SessionUser) => String(u.username || u.name || 'unknown');
const key = (s: unknown) => String(s ?? '').trim().toLowerCase();

function canAccessBranch(u: SessionUser, branchId: string) {
  const allowed = u.allowedBranches;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.includes('*')) return true;
  const b = (branchId || 'hq').toLowerCase();
  return allowed.some((x) => String(x).toLowerCase() === b);
}

async function findProduct(invSSID: string, sku: string) {
  // uncached: ต้องใช้ยอดล่าสุด ไม่ใช่ cache 5 นาที ไม่งั้นได้ ADJ ผิดหลังเพิ่งมี IN/OUT
  const products = await getProductsUncached(invSSID);
  return products.find((p) => key(p.name) === key(sku)) || null;
}

// GET ?sku=&branchId= → รายชื่อช่องที่ต้องนับ (ไม่ส่งจำนวนกลับ = blind count)
export async function GET(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(req.url);
  const sku = String(searchParams.get('sku') || '').trim();
  const branchId = searchParams.get('branchId') || 'hq';
  if (!sku) return NextResponse.json({ error: 'ต้องระบุสินค้า' }, { status: 400 });
  if (!canAccessBranch(user, branchId)) return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });

  try {
    const invSSID = await resolveSpreadsheetId(branchId, 'inventory');
    const [product, extras] = await Promise.all([findProduct(invSSID, sku), readExtraRows(invSSID).catch(() => [])]);
    if (!product) return NextResponse.json({ error: `ไม่พบสินค้า ${sku}` }, { status: 404 });

    const main = String(product.location || '').trim().toUpperCase();
    const locations = Array.from(
      new Set([main, ...extras.filter((e) => key(e.product) === key(sku)).map((e) => e.location)].filter((l) => l && l !== '-')),
    );
    return NextResponse.json({ sku: product.name, unit: product.unit, locations });
  } catch (e) {
    console.error('[pick-check] GET failed', e);
    return NextResponse.json({ error: 'โหลดข้อมูลสินค้าไม่สำเร็จ' }, { status: 500 });
  }
}

// POST { sku, docNum, shelfQty, branchId?, note? }
export async function POST(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (key(user.role) === 'viewer') return NextResponse.json({ error: 'Viewer บันทึกผลนับไม่ได้' }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  const sku = String(body.sku || '').trim();
  const docNum = String(body.docNum || '').trim();
  const branchId = String(body.branchId || 'hq');
  const note = String(body.note || '').trim().slice(0, 300);
  const shelfQty = Number(body.shelfQty);

  if (!sku || !docNum) return NextResponse.json({ error: 'ต้องระบุสินค้าและเลขงาน' }, { status: 400 });
  if (!Number.isFinite(shelfQty) || shelfQty < 0 || !Number.isInteger(shelfQty)) {
    return NextResponse.json({ error: 'จำนวนที่นับต้องเป็นจำนวนเต็ม 0 ขึ้นไป' }, { status: 400 });
  }
  if (!canAccessBranch(user, branchId)) return NextResponse.json({ error: 'ไม่มีสิทธิ์สาขานี้' }, { status: 403 });

  try {
    const [invSSID, docSSID] = await Promise.all([
      resolveSpreadsheetId(branchId, 'inventory'),
      resolveSpreadsheetId(branchId, 'doc'),
    ]);

    // กันส่งซ้ำ (กดสองครั้ง / คิวออฟไลน์ replay): SKU + งานเดียวกัน มีคำขอรออนุมัติอยู่แล้ว
    const existing = (await getAdjustments(invSSID)).find(
      (a) =>
        a.status === ADJ_STATUS.PENDING &&
        a.source === 'PICK_CHECK' &&
        key(a.product_name) === key(sku) &&
        key(a.ref_doc) === key(docNum),
    );
    if (existing) {
      return NextResponse.json(
        { error: 'สินค้านี้ในงานนี้ส่งผลนับไปแล้ว รอแอดมินตรวจสอบ', adjustmentId: existing.id, duplicate: true },
        { status: 409 },
      );
    }

    const [product, reservation] = await Promise.all([findProduct(invSSID, sku), getReservation(docSSID, sku)]);
    if (!product) return NextResponse.json({ error: `ไม่พบสินค้า ${sku}` }, { status: 404 });

    const systemStock = Number(product.stock) || 0;
    const expectedShelf = systemStock + reservation.reservedQty;
    const diff = shelfQty - expectedShelf;
    const requester = userName(user);
    const reservedText = reservation.lines.map((l) => `${l.docNum}:${l.qty}`).join(', ') || '-';
    const detail = `[PICK_CHECK] งาน ${docNum} | ระบบ ${systemStock} + ยังไม่หยิบ ${reservation.reservedQty} (${reservedText}) = ควรมี ${expectedShelf}${note ? ` | ${note}` : ''}`;

    // หลักฐานการนับ (ทั้งกรณีตรงและไม่ตรง) — ใช้เป็น "วันที่นับยืนยันล่าสุด" ในระยะที่ 3
    await addCycleCountEntry({
      product_name: product.name,
      location: String(product.location || '-'),
      due_date: bangkokToday(),
      count_date: bangkokToday(),
      inspector: requester,
      notes: detail,
      system_qty: expectedShelf,
      actual_qty: shelfQty,
      variance: diff,
      status: diff === 0 ? 'Match' : 'Discrepancy',
    });

    if (diff === 0) {
      return NextResponse.json({ match: true, diff: 0, message: 'ยอดตรงกับระบบ ไม่ต้องปรับ' });
    }

    const [adj] = await addAdjustments(invSSID, [
      {
        product_name: product.name,
        qty: diff,
        location: String(product.location || ''),
        reason: 'FOUND_AT_PICK',
        source: 'PICK_CHECK',
        requested_by: requester,
        system_qty: expectedShelf,
        actual_qty: shelfQty,
        notes: detail,
        ref_doc: docNum,
      },
    ]);

    try {
      const { logAction } = await import('@/lib/auditTrail');
      await logAction({
        userId: requester,
        userName: requester,
        action: 'CREATE',
        module: 'StockAdjustment',
        description: `Pick check ${product.name} @ ${docNum}: shelf ${shelfQty} vs expected ${expectedShelf} (ADJ ${diff > 0 ? '+' : ''}${diff})`,
        newValues: { id: adj?.id, sku: product.name, docNum, shelfQty, expectedShelf, reserved: reservation.lines },
      });
    } catch (err) {
      console.warn('[pick-check] audit log failed', err);
    }

    return NextResponse.json({
      match: false,
      diff,
      adjustmentId: adj?.id,
      message:
        diff < 0
          ? `ของขาด ${-diff} ชิ้น ส่งเรื่องให้แอดมินตรวจสอบแล้ว`
          : `ของเกิน ${diff} ชิ้น ส่งเรื่องให้แอดมินตรวจสอบแล้ว`,
    });
  } catch (e) {
    console.error('[pick-check] POST failed', e);
    return NextResponse.json({ error: 'บันทึกผลนับไม่สำเร็จ' }, { status: 500 });
  }
}
