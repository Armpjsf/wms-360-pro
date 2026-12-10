/**
 * ของที่ "ตัด OUT ไปแล้ว แต่ยังอยู่บนชั้น"
 *
 * Flow ปัจจุบัน: ออก Roll Tag (orders/process, orders/finalize) → เขียน OUT ทันทีตามจำนวนในออเดอร์
 * → งานมีสถานะ "กำลังดำเนินการ" จนพนักงานกด "เตรียมของเสร็จ" (→ "รอลูกค้า")
 *
 * ระหว่างนั้นยอดในระบบลดไปแล้ว แต่ของยังไม่ถูกหยิบออกจากชั้น
 * ถ้านับชั้นแล้วเทียบกับยอดระบบตรงๆ จะได้ผลต่างหลอก ต้องบวกยอดของงานพวกนี้กลับก่อน:
 *   expectedShelf = systemStock + reservedQty
 */
import { getSheetData } from '@/lib/googleSheets';
import { DATA_SHEET, STATUS_IN_PROGRESS, STATUS_LEGACY_EDITING } from '@/lib/orderUtils';

// นับเฉพาะสถานะที่ยืนยันชัดว่า OUT ตัดแล้วแต่ยังไม่หยิบ
// (ไม่นับค่าว่าง — แถวเก่าที่ไม่มีสถานะอาจเป็นขยะ จะทำให้ยอดจองพองและได้ ADJ ผิด)
const RESERVING_STATUSES = new Set([STATUS_IN_PROGRESS, STATUS_LEGACY_EDITING]);

export interface ReservedLine {
  docNum: string;
  orderNo: string;
  qty: number;
}

export interface Reservation {
  sku: string;
  reservedQty: number;
  lines: ReservedLine[];
}

const key = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** คลังข้อมูล: [DocNum(A), CustName(B), Seq(C), OrderNo(D), Item(E), Qty(F), Status(G), Link(H), Date(I)] */
export async function getReservation(docSpreadsheetId: string, sku: string): Promise<Reservation> {
  const rows = (await getSheetData(docSpreadsheetId, `'${DATA_SHEET}'!A:I`)) || [];
  const target = key(sku);
  const lines: ReservedLine[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const status = String(r[6] ?? '').trim();
    if (!RESERVING_STATUSES.has(status)) continue;
    if (key(r[4]) !== target) continue;
    const qty = parseFloat(String(r[5] ?? '').replace(/,/g, '')) || 0;
    if (qty <= 0) continue;
    lines.push({ docNum: String(r[0] ?? '').trim(), orderNo: String(r[3] ?? '').trim(), qty });
  }
  return { sku, reservedQty: lines.reduce((a, l) => a + l.qty, 0), lines };
}
