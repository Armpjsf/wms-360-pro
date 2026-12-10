
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { authOptions } from '@/lib/auth';
import { getCycleCountLogs, addCycleCountEntry, addCycleCountEntries, resolveSpreadsheetId, type CycleCountRecord } from '@/lib/googleSheets';
import { addAdjustments } from '@/lib/stockAdjustments';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const records = await getCycleCountLogs();
    
    // Sort by Date Descending (Newest First)
    records.sort((a, b) => {
        const dateA = new Date(a.count_date).getTime();
        const dateB = new Date(b.count_date).getTime();
        return dateB - dateA;
    });

    return NextResponse.json(records);
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch cycle count logs' }, { status: 500 });
  }
}

// วันที่ปัจจุบันตามเวลาไทย (YYYY-MM-DD) — เดิมใช้ toISOString() ซึ่งเป็น UTC ทำให้ก่อน 07:00 ได้วันที่ของเมื่อวาน
const bangkokToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const toNumber = (v: unknown) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
};

// ผลต่างทุกรายการ → สร้างคำขอปรับยอด (ADJ) สถานะ "รอดำเนินการ" ในชีตของสาขานั้น
// ยอดคงเหลือยังไม่เปลี่ยนจนกว่าจะมีคนอนุมัติ (ควรนับซ้ำ/หาสาเหตุก่อนอนุมัติ)
// ผลนับบันทึกไปแล้ว จึงไม่ rollback ถ้าสร้าง ADJ พัง — แจ้ง error กลับให้สร้าง ADJ เองภายหลัง
async function createAdjustmentRequests(
  diffRecords: CycleCountRecord[],
  branchId: string,
  requestedBy: string,
  note: string,
): Promise<{ created: number; error?: string }> {
  if (diffRecords.length === 0) return { created: 0 };
  try {
    const ssid = await resolveSpreadsheetId(branchId || 'hq', 'inventory');
    const created = await addAdjustments(
      ssid,
      diffRecords.map(r => ({
        product_name: r.product_name,
        qty: r.variance,
        location: r.location === '-' ? '' : r.location,
        reason: r.variance < 0 ? 'COUNT_LOSS' : 'COUNT_GAIN',
        source: 'CYCLE_COUNT' as const,
        requested_by: requestedBy,
        system_qty: r.system_qty,
        actual_qty: r.actual_qty,
        notes: note,
        date: r.count_date,
      })),
    );
    return { created: created.length };
  } catch (e) {
    console.error('[cycle-count] create adjustments failed:', e);
    return { created: 0, error: 'บันทึกผลนับแล้ว แต่สร้างคำขอปรับยอดไม่สำเร็จ' };
  }
}

// Batch mode (หน้า /ops/cycle-count): { date, note, branchId, items: [{ sku, location, systemQty, actualQty }] }
async function handleBatch(body: any) {
  const items: any[] = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    return NextResponse.json({ error: 'ไม่มีรายการที่นับ' }, { status: 400 });
  }
  if (items.length > 2000) {
    return NextResponse.json({ error: 'รายการต่อครั้งมากเกินไป (สูงสุด 2000)' }, { status: 400 });
  }

  // @ts-ignore
  const session = await getServerSession(authOptions);
  const inspector = String(body.inspector || session?.user?.name || session?.user?.email || 'System');
  const countDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : bangkokToday();
  const branchId = String(body.branchId || '').trim();
  // CycleCount_Log ไม่มีคอลัมน์สาขา จึงแปะสาขาไว้ในหมายเหตุ (ไม่เปลี่ยน schema ของชีตที่ใช้อยู่)
  const noteParts = [branchId && branchId.toLowerCase() !== 'hq' ? `[Branch: ${branchId}]` : '', String(body.note || '').trim()];
  const notes = noteParts.filter(Boolean).join(' ');

  const records: CycleCountRecord[] = [];
  for (const it of items) {
    const name = String(it.product_name ?? it.sku ?? '').trim();
    const sysQty = toNumber(it.system_qty ?? it.systemQty);
    const actQty = toNumber(it.actual_qty ?? it.actualQty);
    if (!name || !Number.isFinite(actQty)) {
      return NextResponse.json({ error: `ข้อมูลไม่ครบ: ${name || '(ไม่มีชื่อสินค้า)'}` }, { status: 400 });
    }
    const system = Number.isFinite(sysQty) ? sysQty : 0;
    // คำนวณผลต่างฝั่ง server เสมอ ไม่เชื่อค่า variance จาก client
    const variance = actQty - system;
    records.push({
      product_name: name,
      location: String(it.location || '-'),
      due_date: countDate,
      count_date: countDate,
      inspector,
      notes,
      system_qty: system,
      actual_qty: actQty,
      variance,
      status: variance === 0 ? 'Match' : 'Discrepancy',
    });
  }

  await addCycleCountEntries(records);
  const diffRecords = records.filter(r => r.variance !== 0);

  const { created: adjustmentsCreated, error: adjustmentError } = await createAdjustmentRequests(
    diffRecords,
    branchId,
    inspector,
    String(body.note || '').trim(),
  );

  return NextResponse.json({
    message: 'Count recorded successfully',
    saved: records.length,
    discrepancies: diffRecords.length,
    adjustmentsCreated,
    adjustmentError,
  });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    if (Array.isArray(body?.items)) {
      return await handleBatch(body);
    }
    const { 
      product_name, 
      location, 
      system_qty, 
      actual_qty, 
      inspector, 
      notes,
      variance_reason,
      photo_url 
    } = body;

    if (!product_name || actual_qty === undefined) {
        return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    const sysQty = parseFloat(system_qty || '0');
    const actQty = parseFloat(actual_qty);
    const variance = actQty - sysQty;
    const status = variance === 0 ? 'Match' : 'Discrepancy';

    // Combine notes with variance reason if provided
    let fullNotes = notes || '';
    if (variance_reason) {
      fullNotes = fullNotes ? `${fullNotes} | Reason: ${variance_reason}` : `Reason: ${variance_reason}`;
    }
    if (photo_url) {
      fullNotes = fullNotes ? `${fullNotes} | Photo: ${photo_url}` : `Photo: ${photo_url}`;
    }

    const newRecord: CycleCountRecord = {
        product_name,
        location: location || '-',
        due_date: bangkokToday(),
        count_date: bangkokToday(),
        inspector: inspector || 'System',
        notes: fullNotes,
        system_qty: sysQty,
        actual_qty: actQty,
        variance,
        status
    };

    const success = await addCycleCountEntry(newRecord);

    if (success) {
        const adj = Number.isFinite(variance) && variance !== 0
          ? await createAdjustmentRequests([newRecord], String(body.branchId || ''), newRecord.inspector, fullNotes)
          : { created: 0 };
        return NextResponse.json({ 
          message: 'Count recorded successfully', 
          variance,
          has_variance: variance !== 0,
          adjustmentsCreated: adj.created,
          adjustmentError: adj.error,
        });
    } else {
        return NextResponse.json({ error: 'Failed to record count' }, { status: 500 });
    }

  } catch (error) {
    console.error('Error recording cycle count:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function DELETE() {
  // ล้าง log = ลบหลักฐานที่ ADJ อ้างอิง → จำกัดเฉพาะ Super Admin
  // @ts-ignore
  const session = await getServerSession(authOptions);
  if (String((session?.user as any)?.role || '').toLowerCase() !== 'super admin') {
    return NextResponse.json({ error: 'เฉพาะ Super Admin เท่านั้น' }, { status: 403 });
  }
  try {
    const { clearSheetRange, PRODUCT_SPREADSHEET_ID } = await import('@/lib/googleSheets');
    
    // Clear everything from A2 (keep headers) to the bottom of the sheet
    await clearSheetRange(PRODUCT_SPREADSHEET_ID, "'CycleCount_Log'!A2:J"); // Note: Single quotes for sheet name in range if it has underscore? Google Sheets handles it, but safety is good.
    // 'CycleCount_Log' does not strictly typically need quotes unless spaces, but good practice.
    // Wait, in lib/googleSheets.ts it uses SPREADSHEET_ID from process.env usually, but also exports a constant. 
    // The export in lib/googleSheets.ts line 408 is what I should rely on or the helper's internal logic.
    // Actually `clearSheetRange` takes an ID. 
    
    return NextResponse.json({ message: 'Cycle Count Log cleared successfully' });
  } catch (error) {
    console.error('Error clearing cycle count log:', error);
    return NextResponse.json({ error: 'Failed to clear log' }, { status: 500 });
  }
}
