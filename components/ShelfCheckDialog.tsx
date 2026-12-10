'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, MapPin, X } from 'lucide-react';
import { getApiUrl } from '@/lib/config';

/**
 * นับของบนชั้นแบบ blind (ไม่โชว์ยอดระบบ) แล้วส่งไป /api/stock-adjustments/pick-check
 * ใช้ในหน้า mobile/jobs: ปุ่ม "ของไม่ตรง" (ระยะ 1) และเช็คตอนของจะหมด (ระยะ 2)
 *
 * ไม่รองรับออฟไลน์โดยตั้งใจ: ระบบต้องเทียบกับยอด ณ เวลาที่นับ ถ้าส่งย้อนหลังตอนกลับมาออนไลน์
 * ยอดอาจเปลี่ยนไปแล้ว (มีงานอื่นถูกจัด) ทำให้ได้ ADJ ผิด
 */
export interface ShelfCheckTarget {
  sku: string;
  docNum: string;
  orderQty?: number | string;
}

export default function ShelfCheckDialog({
  target,
  onClose,
  branchId,
}: {
  target: ShelfCheckTarget | null;
  onClose: (result?: { match: boolean; diff: number; message: string }) => void;
  branchId?: string;
}) {
  const [locations, setLocations] = useState<string[]>([]);
  const [unit, setUnit] = useState('');
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [qty, setQty] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ match: boolean; diff: number; message: string } | null>(null);

  useEffect(() => {
    if (!target) return;
    setQty('');
    setNote('');
    setError('');
    setResult(null);
    setLocations([]);
    setLoadingInfo(true);
    const params = new URLSearchParams({ sku: target.sku, ...(branchId ? { branchId } : {}) });
    fetch(getApiUrl(`/api/stock-adjustments/pick-check?${params}`), { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        setLocations(Array.isArray(data.locations) ? data.locations : []);
        setUnit(data.unit || '');
      })
      .catch((e) => setError(`โหลดตำแหน่งไม่สำเร็จ: ${e.message}`))
      .finally(() => setLoadingInfo(false));
  }, [target, branchId]);

  if (!target) return null;

  const valid = /^\d+$/.test(qty.trim());

  const submit = async () => {
    if (!valid || submitting) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setError('ต้องเชื่อมต่ออินเทอร์เน็ตก่อนส่งผลนับ (ไม่เก็บไว้ส่งทีหลัง เพราะยอดอาจเปลี่ยน)');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(getApiUrl('/api/stock-adjustments/pick-check'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sku: target.sku,
          docNum: target.docNum,
          shelfQty: Number(qty.trim()),
          note: note.trim(),
          ...(branchId ? { branchId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setResult({ match: !!data.match, diff: Number(data.diff) || 0, message: data.message || 'บันทึกแล้ว' });
    } catch (e: any) {
      setError(e.message || 'ส่งผลนับไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-3">
      <div className="w-full max-w-md bg-white rounded-[1.75rem] shadow-2xl overflow-hidden">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-slate-100">
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-widest text-amber-600">ของไม่ตรง • นับของบนชั้น</p>
            <h3 className="text-lg font-black text-slate-900 truncate">{target.sku}</h3>
            <p className="text-xs text-slate-400">งาน {target.docNum}</p>
          </div>
          <button
            type="button"
            onClick={() => onClose(result || undefined)}
            className="p-2 rounded-xl bg-slate-100 text-slate-500"
            aria-label="ปิด"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {result ? (
          <div className="p-5 space-y-4">
            <div
              className={`rounded-2xl p-4 border text-sm font-bold ${
                result.match ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              {result.message}
            </div>
            {!result.match && result.diff < 0 && (
              <p className="text-xs text-slate-500">
                จัดส่งเท่าที่มีของจริง แล้วแจ้งแอดมินให้แก้จำนวนในออเดอร์ (ระบบไม่แก้บิลลูกค้าให้อัตโนมัติ)
              </p>
            )}
            <button
              type="button"
              onClick={() => onClose(result)}
              className="w-full py-3.5 rounded-2xl bg-slate-900 text-white font-bold"
            >
              ตกลง
            </button>
          </div>
        ) : (
          <div className="p-5 space-y-4">
            <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3 text-xs text-slate-600 space-y-1.5">
              <p className="font-bold text-slate-800">นับรวมทุกช่องต่อไปนี้:</p>
              {loadingInfo ? (
                <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
              ) : locations.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {locations.map((l) => (
                    <span key={l} className="inline-flex items-center gap-1 rounded-lg bg-white border border-orange-200 px-2 py-0.5 font-mono font-bold text-orange-700">
                      <MapPin className="w-3 h-3" /> {l}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-slate-400">ไม่มีข้อมูลตำแหน่ง — นับทุกที่ที่มีสินค้านี้</p>
              )}
              <p className="flex gap-1.5 text-amber-700">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                ถ้าหยิบของของงานนี้ออกมาแล้ว ให้นับรวมของที่หยิบออกมาด้วย
              </p>
            </div>

            <label className="block">
              <span className="text-xs font-bold text-slate-500">นับได้ทั้งหมด{unit ? ` (${unit})` : ''}</span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                autoFocus
                className="mt-1 w-full text-center text-3xl font-black py-3 rounded-2xl border-2 border-slate-200 focus:border-amber-500 focus:outline-none"
                placeholder="0"
              />
            </label>

            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={300}
              placeholder="หมายเหตุ (ถ้ามี) เช่น เจอของอยู่ผิดช่อง"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
            />

            {error && <p className="text-xs font-bold text-rose-600">{error}</p>}

            <button
              type="button"
              onClick={submit}
              disabled={!valid || submitting}
              className="w-full py-3.5 rounded-2xl bg-amber-500 hover:bg-amber-600 text-white font-black disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              ส่งผลนับ
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
