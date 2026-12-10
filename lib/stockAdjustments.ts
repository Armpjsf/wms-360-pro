// Stock Adjustment (ADJ): ปรับยอดคงเหลือจากผลตรวจนับ (cycle count) แบบมีหลักฐานและผ่านการอนุมัติ
//
// หลักการ:
// - ไม่เขียนทับยอดคงเหลือตรงๆ ยอดต้องคำนวณจาก movement ได้เสมอ (IN − OUT − Damage + ADJ)
// - ไม่ใช้ชีต IN/OUT เพราะชีต OUT มีสูตรมูลค่า/ต้นทุน/กำไร ถ้าเอาของขาดไปลงเป็น OUT รายงานยอดขายจะเพี้ยน
// - ยอดจะเปลี่ยนจริงก็ต่อเมื่อ status = "อนุมัติแล้ว" (ใช้คำเดียวกับชีต Damage)
//   ต้องเติมเทอมนี้ในสูตรคอลัมน์คงเหลือของ '📊 รายงานสินค้าคงเหลือ' ทุกสเปรดชีตที่ใช้:
//   +SUMIFS('Adjustment_Log'!D:D,'Adjustment_Log'!C:C,<ชื่อสินค้า>,'Adjustment_Log'!H:H,"อนุมัติแล้ว")

import {
  appendSheetData,
  batchUpdateSheetData,
  ensureSheetExists,
  getSheetData,
} from '@/lib/googleSheets';

export const ADJUSTMENT_SHEET = 'Adjustment_Log';

export const ADJ_STATUS = {
  PENDING: 'รอดำเนินการ',
  APPROVED: 'อนุมัติแล้ว',
  REJECTED: 'ปฏิเสธ',
} as const;
export type AdjustmentStatus = (typeof ADJ_STATUS)[keyof typeof ADJ_STATUS];

export const ADJ_REASONS = [
  'COUNT_LOSS', // นับได้น้อยกว่าระบบ
  'COUNT_GAIN', // นับได้มากกว่าระบบ
  'MISPICK', // หยิบผิด/จ่ายผิดตัว
  'UNRECORDED_IN', // รับเข้าแล้วไม่ได้คีย์
  'UNRECORDED_OUT', // จ่ายออกแล้วไม่ได้คีย์
  'DAMAGE_UNREPORTED', // ชำรุดแต่ไม่ได้แจ้ง
  'FOUND_AT_PICK', // เจอตอนหยิบของ ไม่ทราบสาเหตุ/ออเดอร์ต้นเหตุ (Ref_Doc = ออเดอร์ที่ทำให้เจอ ไม่ใช่ต้นเหตุ)
  'OVER_SHIPMENT', // ยืนยันแล้วว่าจ่ายเกินจากออเดอร์ (Ref_Doc = ออเดอร์ต้นเหตุ)
  'SHORT_SHIPMENT', // ยืนยันแล้วว่าจ่ายขาดจากออเดอร์ (Ref_Doc = ออเดอร์ต้นเหตุ)
  'OTHER',
] as const;
export type AdjustmentReason = (typeof ADJ_REASONS)[number];

// A..O — ห้ามสลับลำดับ เพราะสูตรในชีตอ้าง C (สินค้า), D (จำนวน), H (สถานะ)
export const ADJUSTMENT_HEADERS = [
  'ID', // A
  'Date', // B
  'Product', // C
  'Qty (+/-)', // D
  'Location', // E
  'Reason', // F
  'Source', // G  CYCLE_COUNT | MANUAL
  'Status', // H
  'Requested_By', // I
  'Approved_By', // J
  'Approved_At', // K
  'System_Qty', // L  ยอดระบบ ณ เวลานับ (snapshot)
  'Actual_Qty', // M
  'Notes', // N
  'Ref_Doc', // O  เลขออเดอร์/เอกสารอ้างอิง
  'Reason_Detail', // P  คำอธิบายเหตุผล (บังคับเมื่อเหตุผล = OTHER)
];

export const ADJ_SOURCES = ['CYCLE_COUNT', 'MANUAL', 'PICK_CHECK'] as const;
export type AdjustmentSource = (typeof ADJ_SOURCES)[number];

// เหตุผลที่ระบุต้นเหตุชัด ต้องมีเลขออเดอร์อ้างอิงก่อนอนุมัติ
export const REASONS_REQUIRING_REF: readonly string[] = ['FOUND_AT_PICK', 'OVER_SHIPMENT', 'SHORT_SHIPMENT', 'MISPICK'];

export interface StockAdjustment {
  rowNumber: number;
  id: string;
  date: string;
  product_name: string;
  qty: number;
  location: string;
  reason: string;
  source: string;
  status: string;
  requested_by: string;
  approved_by: string;
  approved_at: string;
  system_qty: number | null;
  actual_qty: number | null;
  notes: string;
  ref_doc: string;
  reason_detail: string;
}

export interface NewStockAdjustment {
  product_name: string;
  qty: number;
  location?: string;
  reason: AdjustmentReason | string;
  source: AdjustmentSource;
  requested_by: string;
  ref_doc?: string;
  reason_detail?: string;
  system_qty?: number | null;
  actual_qty?: number | null;
  notes?: string;
  date?: string;
}

const num = (v: unknown): number | null => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (s === '') return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
};

export const bangkokToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const bangkokNow = () =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date());

const newId = (date: string, i: number) =>
  `ADJ-${date.replace(/-/g, '')}-${Date.now().toString(36).toUpperCase()}${i.toString(36).toUpperCase().padStart(2, '0')}`;

export async function ensureAdjustmentSheet(spreadsheetId: string) {
  await ensureSheetExists(spreadsheetId, ADJUSTMENT_SHEET, ADJUSTMENT_HEADERS);
}

// ชีตที่สร้างก่อนมีคอลัมน์ O/P — ใส่หัวให้ครั้งเดียว (สูตรยอดคงเหลืออ่านแค่ C/D/H จึงไม่กระทบยอด)
async function ensureExtraHeaders(spreadsheetId: string) {
  try {
    const head = await getSheetData(spreadsheetId, `'${ADJUSTMENT_SHEET}'!O1:P1`);
    if (!head?.[0]?.[0] || !head?.[0]?.[1]) {
      await batchUpdateSheetData(spreadsheetId, [
        { range: `'${ADJUSTMENT_SHEET}'!O1:P1`, values: [['Ref_Doc', 'Reason_Detail']] },
      ]);
    }
  } catch (e) {
    console.warn('[Adjustment] could not label O/P headers', e);
  }
}

function rowToAdjustment(r: any[], rowNumber: number): StockAdjustment {
  return {
    rowNumber,
    id: String(r[0] ?? ''),
    date: String(r[1] ?? ''),
    product_name: String(r[2] ?? ''),
    qty: num(r[3]) ?? 0,
    location: String(r[4] ?? ''),
    reason: String(r[5] ?? ''),
    source: String(r[6] ?? ''),
    status: String(r[7] ?? '') || ADJ_STATUS.PENDING,
    requested_by: String(r[8] ?? ''),
    approved_by: String(r[9] ?? ''),
    approved_at: String(r[10] ?? ''),
    system_qty: num(r[11]),
    actual_qty: num(r[12]),
    notes: String(r[13] ?? ''),
    ref_doc: String(r[14] ?? ''),
    reason_detail: String(r[15] ?? ''),
  };
}

/** อ่านทั้งชีต ถ้ายังไม่มีชีตคืน [] (ไม่สร้างชีตตอนอ่าน) */
export async function getAdjustments(spreadsheetId: string): Promise<StockAdjustment[]> {
  let data: any[][] | null | undefined;
  try {
    data = await getSheetData(spreadsheetId, `'${ADJUSTMENT_SHEET}'!A1:P`);
  } catch {
    return [];
  }
  if (!data || data.length < 2) return [];
  return data
    .slice(1)
    .map((r, i) => rowToAdjustment(r, i + 2))
    .filter((a) => a.id && a.product_name);
}

export async function addAdjustments(
  spreadsheetId: string,
  items: NewStockAdjustment[],
): Promise<StockAdjustment[]> {
  const rows = items.filter((it) => it.product_name && Number.isFinite(it.qty) && it.qty !== 0);
  if (rows.length === 0) return [];
  await ensureAdjustmentSheet(spreadsheetId);
  await ensureExtraHeaders(spreadsheetId);

  const created: StockAdjustment[] = rows.map((it, i) => {
    const date = it.date || bangkokToday();
    return {
      rowNumber: 0,
      id: newId(date, i),
      date,
      product_name: it.product_name.trim(),
      qty: it.qty,
      location: (it.location || '').trim().toUpperCase(),
      reason: it.reason,
      source: it.source,
      status: ADJ_STATUS.PENDING,
      requested_by: it.requested_by,
      approved_by: '',
      approved_at: '',
      system_qty: it.system_qty ?? null,
      actual_qty: it.actual_qty ?? null,
      notes: it.notes || '',
      ref_doc: (it.ref_doc || '').trim(),
      reason_detail: (it.reason_detail || '').trim(),
    };
  });

  await appendSheetData(
    spreadsheetId,
    `'${ADJUSTMENT_SHEET}'!A:P`,
    created.map((a) => [
      a.id,
      a.date,
      a.product_name,
      a.qty,
      // ใส่ ' นำหน้ากัน Sheets แปลงพิกัดอย่าง 1-02 เป็นวันที่ (แบบเดียวกับชีต Damage)
      a.location ? `'${a.location}` : '',
      a.reason,
      a.source,
      a.status,
      a.requested_by,
      '',
      '',
      a.system_qty ?? '',
      a.actual_qty ?? '',
      a.notes,
      a.ref_doc ? `'${a.ref_doc}` : '',
      a.reason_detail ? `'${a.reason_detail}` : '',
    ]),
    'INSERT_ROWS',
  );
  return created;
}

export interface DecisionResult {
  id: string;
  ok: boolean;
  error?: string;
  adjustment?: StockAdjustment;
}

/**
 * อนุมัติ/ปฏิเสธเป็นรายการ อ้างด้วย ID (ไม่ใช้ rowIndex จาก client เพราะแถวอาจเลื่อน)
 * เปลี่ยนได้เฉพาะรายการที่ยัง "รอดำเนินการ" — กันอนุมัติซ้ำ หรือกลับสถานะรายการที่ลงยอดไปแล้ว
 * ถ้าบันทึกผิด ให้สร้าง ADJ ใหม่กลับรายการแทน (audit trail จะได้ไม่หาย)
 */
export async function decideAdjustments(
  spreadsheetId: string,
  ids: string[],
  decision: typeof ADJ_STATUS.APPROVED | typeof ADJ_STATUS.REJECTED,
  approver: string,
  opts: { allowSelfApprove?: boolean } = {},
): Promise<DecisionResult[]> {
  const all = await getAdjustments(spreadsheetId);
  const byId = new Map(all.map((a) => [a.id, a]));
  const at = bangkokNow();
  const results: DecisionResult[] = [];
  const updates: { range: string; values: any[][] }[] = [];

  for (const id of Array.from(new Set(ids))) {
    const adj = byId.get(id);
    if (!adj) {
      results.push({ id, ok: false, error: 'ไม่พบรายการ' });
      continue;
    }
    if (adj.status !== ADJ_STATUS.PENDING) {
      results.push({ id, ok: false, error: `สถานะเป็น "${adj.status}" แล้ว` });
      continue;
    }
    if (
      decision === ADJ_STATUS.APPROVED &&
      !opts.allowSelfApprove &&
      adj.requested_by &&
      adj.requested_by.toLowerCase() === approver.toLowerCase()
    ) {
      results.push({ id, ok: false, error: 'ผู้ขอปรับยอดอนุมัติรายการของตัวเองไม่ได้' });
      continue;
    }
    if (decision === ADJ_STATUS.APPROVED && adj.reason === 'OTHER' && !adj.reason_detail.trim()) {
      results.push({ id, ok: false, error: 'เหตุผล "อื่นๆ" ต้องพิมพ์คำอธิบายก่อนอนุมัติ' });
      continue;
    }
    if (decision === ADJ_STATUS.APPROVED && REASONS_REQUIRING_REF.includes(adj.reason) && !adj.ref_doc) {
      results.push({ id, ok: false, error: `เหตุผล ${adj.reason} ต้องระบุเลขออเดอร์อ้างอิงก่อนอนุมัติ` });
      continue;
    }
    // H=Status, I=Requested_By (ห้ามแตะ), J=Approved_By, K=Approved_At
    updates.push(
      { range: `'${ADJUSTMENT_SHEET}'!H${adj.rowNumber}`, values: [[decision]] },
      { range: `'${ADJUSTMENT_SHEET}'!J${adj.rowNumber}:K${adj.rowNumber}`, values: [[approver, at]] },
    );
    results.push({ id, ok: true, adjustment: { ...adj, status: decision, approved_by: approver, approved_at: at } });
  }

  // ยิงครั้งเดียว (1 API call) กัน Sheets write quota ตอนอนุมัติทีละหลายสิบรายการ
  await batchUpdateSheetData(spreadsheetId, updates);
  return results;
}

/**
 * แก้เหตุผล/เลขอ้างอิงได้เฉพาะรายการที่ยัง "รอดำเนินการ" (ก่อนอนุมัติ)
 * ผู้อนุมัติใช้จัดประเภทให้ถูก เช่น COUNT_LOSS → OVER_SHIPMENT พร้อมเลขออเดอร์
 */
export async function updateAdjustmentDetails(
  spreadsheetId: string,
  id: string,
  patch: { reason?: string; ref_doc?: string; reason_detail?: string },
): Promise<StockAdjustment> {
  const adj = (await getAdjustments(spreadsheetId)).find((a) => a.id === id);
  if (!adj) throw new Error('ไม่พบรายการ');
  if (adj.status !== ADJ_STATUS.PENDING) throw new Error(`สถานะเป็น "${adj.status}" แล้ว แก้ไขไม่ได้`);

  const updates: { range: string; values: any[][] }[] = [];
  const next = { ...adj };
  if (patch.reason !== undefined) {
    if (!(ADJ_REASONS as readonly string[]).includes(patch.reason)) throw new Error(`เหตุผลไม่ถูกต้อง: ${patch.reason}`);
    next.reason = patch.reason;
    updates.push({ range: `'${ADJUSTMENT_SHEET}'!F${adj.rowNumber}`, values: [[patch.reason]] });
  }
  if (patch.ref_doc !== undefined) {
    next.ref_doc = patch.ref_doc.trim();
    updates.push({ range: `'${ADJUSTMENT_SHEET}'!O${adj.rowNumber}`, values: [[next.ref_doc ? `'${next.ref_doc}` : '']] });
  }
  if (patch.reason_detail !== undefined) {
    next.reason_detail = patch.reason_detail.trim();
    // ' นำหน้ากัน Sheets ตีความข้อความที่ขึ้นต้นด้วย = + - เป็นสูตร
    updates.push({
      range: `'${ADJUSTMENT_SHEET}'!P${adj.rowNumber}`,
      values: [[next.reason_detail ? `'${next.reason_detail}` : '']],
    });
  }
  if (updates.length) {
    await ensureExtraHeaders(spreadsheetId);
    await batchUpdateSheetData(spreadsheetId, updates);
  }
  return next;
}
