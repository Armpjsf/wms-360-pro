'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Loader2, RefreshCw, Scale, X } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { getApiUrl } from '@/lib/config';

interface Adjustment {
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

const PENDING = 'รอดำเนินการ';

const REASON_LABEL: Record<string, string> = {
  COUNT_LOSS: 'นับขาด',
  COUNT_GAIN: 'นับเกิน',
  MISPICK: 'หยิบผิด',
  UNRECORDED_IN: 'รับเข้าไม่ได้คีย์',
  UNRECORDED_OUT: 'จ่ายออกไม่ได้คีย์',
  DAMAGE_UNREPORTED: 'ชำรุดไม่ได้แจ้ง',
  FOUND_AT_PICK: 'เจอตอนหยิบ (ไม่ทราบสาเหตุ)',
  OVER_SHIPMENT: 'จ่ายเกิน (รู้ออเดอร์)',
  SHORT_SHIPMENT: 'จ่ายขาด (รู้ออเดอร์)',
  OTHER: 'อื่นๆ',
};

// ตรงกับ REASONS_REQUIRING_REF ฝั่ง server — อนุมัติไม่ได้ถ้ายังไม่มีเลขอ้างอิง
const NEEDS_REF = ['FOUND_AT_PICK', 'OVER_SHIPMENT', 'SHORT_SHIPMENT', 'MISPICK'];

const SOURCE_LABEL: Record<string, string> = {
  CYCLE_COUNT: 'นับสต็อก',
  PICK_CHECK: 'ตอนหยิบ',
  MANUAL: 'ขอเอง',
};

/**
 * รายการขอปรับยอด (ADJ) ที่รออนุมัติของสาขาปัจจุบัน
 * ยอดคงเหลือเปลี่ยนก็ต่อเมื่ออนุมัติแล้วเท่านั้น
 */
export default function AdjustmentApprovalPanel({
  branchId,
  refreshKey,
  priceBySku,
}: {
  branchId: string;
  refreshKey: number;
  priceBySku?: Record<string, number>;
}) {
  const [items, setItems] = useState<Adjustment[]>([]);
  const [canApprove, setCanApprove] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        getApiUrl(`/api/stock-adjustments?branchId=${encodeURIComponent(branchId)}&status=${encodeURIComponent(PENDING)}`),
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setItems(Array.isArray(data.items) ? data.items : []);
      setCanApprove(!!data.canApprove);
      setSelected(new Set());
    } catch (e: any) {
      toast.error('โหลดรายการปรับยอดไม่สำเร็จ: ' + e.message);
    } finally {
      setLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const totals = useMemo(() => {
    const pick = items.filter((i) => selected.has(i.id));
    const value = pick.reduce((acc, i) => acc + i.qty * (priceBySku?.[i.product_name] || 0), 0);
    return { count: pick.length, value };
  }, [items, selected, priceBySku]);

  // แก้เหตุผล/เลขอ้างอิงก่อนอนุมัติ (บันทึกทันทีที่เปลี่ยน/ออกจากช่อง)
  const saveDetails = async (
    a: Adjustment,
    patch: { reason?: string; ref_doc?: string; reason_detail?: string },
  ) => {
    if (patch.reason !== undefined && patch.reason === a.reason) return;
    if (patch.ref_doc !== undefined && patch.ref_doc.trim() === a.ref_doc) return;
    if (patch.reason_detail !== undefined && patch.reason_detail.trim() === (a.reason_detail || '')) return;
    try {
      const res = await fetch(getApiUrl('/api/stock-adjustments'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchId, id: a.id, ...patch }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setItems((prev) => prev.map((x) => (x.id === a.id ? { ...x, ...data.item } : x)));
      toast.success('บันทึกแล้ว');
    } catch (e: any) {
      toast.error('แก้ไขไม่สำเร็จ: ' + e.message);
    }
  };

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const decide = async (action: 'approve' | 'reject') => {
    if (selected.size === 0) return;
    const verb = action === 'approve' ? 'อนุมัติ (ยอดคงเหลือจะเปลี่ยนทันที)' : 'ปฏิเสธ';
    if (!window.confirm(`${verb} ${selected.size} รายการ ใช่ไหม?`)) return;
    setBusy(true);
    try {
      const res = await fetch(getApiUrl('/api/stock-adjustments'), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchId, ids: Array.from(selected), action }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const failed = (data.results || []).filter((r: any) => !r.ok);
      if (data.updated) toast.success(`${action === 'approve' ? 'อนุมัติ' : 'ปฏิเสธ'}แล้ว ${data.updated} รายการ`);
      if (failed.length) toast.error(`ไม่สำเร็จ ${failed.length} รายการ: ${failed[0].error}`);
      await load();
    } catch (e: any) {
      toast.error('Error: ' + e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white border border-violet-200 rounded-2xl shadow-lg overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-violet-100 bg-violet-50/60">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-violet-600 text-white">
            <Scale className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-black text-slate-900 text-sm">คำขอปรับยอดสต๊อก (รออนุมัติ)</h2>
            <p className="text-[11px] text-slate-500">
              ยอดคงเหลือจะเปลี่ยนหลังอนุมัติเท่านั้น • แนะนำให้นับซ้ำหรือเช็ครับ/จ่ายที่ยังไม่คีย์ก่อนอนุมัติ
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="px-3 py-2 rounded-xl text-xs font-bold border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> รีเฟรช
          </button>
          {canApprove && (
            <>
              <button
                type="button"
                onClick={() => decide('reject')}
                disabled={busy || selected.size === 0}
                className="px-3 py-2 rounded-xl text-xs font-bold border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 flex items-center gap-1.5 disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" /> ปฏิเสธ
              </button>
              <button
                type="button"
                onClick={() => decide('approve')}
                disabled={busy || selected.size === 0}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-violet-600 hover:bg-violet-700 text-white flex items-center gap-1.5 disabled:opacity-50 shadow-md"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                อนุมัติ {selected.size > 0 ? `(${selected.size})` : ''}
              </button>
            </>
          )}
        </div>
      </div>

      {canApprove && totals.count > 0 && priceBySku && (
        <div className="px-4 py-2 text-[11px] text-slate-600 bg-slate-50 border-b border-slate-100">
          เลือก {totals.count} รายการ • มูลค่าผลต่างโดยประมาณ{' '}
          <span className={`font-bold ${totals.value < 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
            {totals.value.toLocaleString(undefined, { maximumFractionDigits: 2 })} บาท
          </span>{' '}
          (ราคาจากรายการสินค้า ณ ปัจจุบัน)
        </div>
      )}

      {loading ? (
        <div className="p-6 flex justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-violet-600" />
        </div>
      ) : items.length === 0 ? (
        <p className="p-6 text-center text-xs text-slate-400">ไม่มีรายการรออนุมัติ</p>
      ) : (
        <div className="overflow-x-auto max-h-[50vh]">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-500 sticky top-0">
              <tr>
                {canApprove && (
                  <th className="px-3 py-2 w-8">
                    <input
                      type="checkbox"
                      aria-label="เลือกทั้งหมด"
                      checked={selected.size === items.length}
                      onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())}
                    />
                  </th>
                )}
                <th className="text-left px-3 py-2">วันที่</th>
                <th className="text-left px-3 py-2">สินค้า</th>
                <th className="text-left px-3 py-2">พิกัด</th>
                <th className="text-right px-3 py-2">ระบบ</th>
                <th className="text-right px-3 py-2">นับจริง</th>
                <th className="text-right px-3 py-2">ปรับ</th>
                <th className="text-left px-3 py-2">เหตุผล</th>
                <th className="text-left px-3 py-2">เลขอ้างอิง</th>
                <th className="text-left px-3 py-2">ที่มา / ผู้ขอ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((a) => (
                <tr key={a.id} className="hover:bg-violet-50/40">
                  {canApprove && (
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label={`เลือก ${a.product_name}`}
                        checked={selected.has(a.id)}
                        onChange={() => toggle(a.id)}
                      />
                    </td>
                  )}
                  <td className="px-3 py-2 font-mono text-slate-500">{a.date}</td>
                  <td className="px-3 py-2 font-bold text-slate-900" title={a.notes || a.id}>
                    {a.product_name}
                  </td>
                  <td className="px-3 py-2 font-mono text-slate-600">{a.location || '-'}</td>
                  <td className="px-3 py-2 text-right font-mono">{a.system_qty ?? '-'}</td>
                  <td className="px-3 py-2 text-right font-mono">{a.actual_qty ?? '-'}</td>
                  <td
                    className={`px-3 py-2 text-right font-mono font-black ${a.qty < 0 ? 'text-rose-600' : 'text-emerald-600'}`}
                  >
                    {a.qty > 0 ? `+${a.qty}` : a.qty}
                  </td>
                  <td className="px-3 py-2">
                    {canApprove ? (
                      <select
                        aria-label={`เหตุผล ${a.product_name}`}
                        value={a.reason}
                        onChange={(e) => saveDetails(a, { reason: e.target.value })}
                        className="border border-slate-200 rounded-lg px-1.5 py-1 bg-white text-xs"
                      >
                        {Object.entries(REASON_LABEL).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    ) : (
                      REASON_LABEL[a.reason] || a.reason
                    )}
                    {a.reason === 'OTHER' &&
                      (canApprove ? (
                        <input
                          key={`${a.id}-detail-${a.reason_detail}`}
                          aria-label={`คำอธิบายเหตุผล ${a.product_name}`}
                          defaultValue={a.reason_detail}
                          onBlur={(e) => saveDetails(a, { reason_detail: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          }}
                          maxLength={300}
                          placeholder="พิมพ์เหตุผล (ต้องใส่)"
                          className={`mt-1 block w-48 border rounded-lg px-1.5 py-1 text-xs ${
                            a.reason_detail ? 'border-slate-200' : 'border-rose-300 bg-rose-50'
                          }`}
                        />
                      ) : (
                        a.reason_detail && <p className="mt-0.5 text-[11px] text-slate-500">{a.reason_detail}</p>
                      ))}
                  </td>
                  <td className="px-3 py-2">
                    {canApprove ? (
                      <input
                        key={`${a.id}-${a.ref_doc}`}
                        aria-label={`เลขอ้างอิง ${a.product_name}`}
                        defaultValue={a.ref_doc}
                        onBlur={(e) => saveDetails(a, { ref_doc: e.target.value })}
                        placeholder={NEEDS_REF.includes(a.reason) ? 'ต้องใส่' : '-'}
                        className={`w-28 border rounded-lg px-1.5 py-1 font-mono text-xs ${
                          NEEDS_REF.includes(a.reason) && !a.ref_doc ? 'border-rose-300 bg-rose-50' : 'border-slate-200'
                        }`}
                      />
                    ) : (
                      <span className="font-mono">{a.ref_doc || '-'}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-slate-500">
                    <span className="inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600 mr-1">
                      {SOURCE_LABEL[a.source] || a.source}
                    </span>
                    {a.requested_by}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
