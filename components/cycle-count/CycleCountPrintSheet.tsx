'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

export interface PrintCountItem {
  sku: string;
  location: string;
  systemQty: number;
  actualQty: string;
  variance: number;
}

export type CycleCountPrintMode = 'sheet' | 'result';

interface Props {
  mode: CycleCountPrintMode;
  items: PrintCountItem[];
  countDate: string;
  countNote: string;
  blind: boolean;
}

// เอกสารพิมพ์ของหน้า Cycle Count — render ผ่าน portal ไปไว้ใต้ <body> แล้วใช้ @media print
// ซ่อนทุกอย่างอื่น (Sidebar/แอปทั้งหน้า) ให้เหลือเฉพาะเอกสาร โดยไม่ต้องแก้ layout กลาง
//  - sheet  = ใบนับเปล่า ให้พนักงานจดยอดหน้างาน (โหมด Blind ไม่พิมพ์ยอดระบบ)
//  - result = ผลการนับ/ผลต่าง จากยอดที่กรอกบนหน้าจอ
export default function CycleCountPrintSheet({ mode, items, countDate, countNote, blind }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;

  const rows =
    mode === 'sheet'
      ? [...items].sort(
          (a, b) => a.location.localeCompare(b.location, 'th', { numeric: true }) || a.sku.localeCompare(b.sku, 'th')
        )
      : items.filter(i => i.actualQty !== '');

  const dateLabel = countDate
    ? new Date(countDate).toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric' })
    : '-';
  const docNo = `${mode === 'sheet' ? 'CS' : 'CC'}-${countDate.slice(2).replace(/-/g, '')}`;
  const matched = rows.filter(r => r.variance === 0).length;
  const netVariance = rows.reduce((s, r) => s + r.variance, 0);
  const showSystem = mode === 'result' || !blind;

  return createPortal(
    <div id="cc-print-root" className="hidden print:block bg-white text-black text-[11px] leading-snug">
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 12mm; }
          body > *:not(#cc-print-root) { display: none !important; }
          #cc-print-root { display: block !important; }
          #cc-print-root tr { break-inside: avoid; }
          #cc-print-root thead { display: table-header-group; }
        }
      `}</style>

      <div className="flex items-start justify-between border-b-2 border-black pb-2 mb-3">
        <div>
          <div className="text-lg font-bold">{mode === 'sheet' ? 'ใบนับสต็อก' : 'รายงานผลตรวจนับสต็อก'}</div>
          <div className="text-[10px] uppercase tracking-wider">
            {mode === 'sheet' ? 'Cycle Count Sheet' : 'Cycle Count Result & Variance'}
          </div>
        </div>
        <table className="text-[11px]">
          <tbody>
            <tr><td className="pr-3 text-gray-600">เลขที่</td><td className="font-mono font-bold">{docNo}</td></tr>
            <tr><td className="pr-3 text-gray-600">วันที่รอบนับ</td><td>{dateLabel}</td></tr>
            <tr><td className="pr-3 text-gray-600">จำนวน</td><td>{rows.length} รายการ</td></tr>
            {mode === 'sheet' && (
              <tr><td className="pr-3 text-gray-600">โหมด</td><td>{blind ? 'Blind (ซ่อนยอดระบบ)' : 'แสดงยอดระบบ'}</td></tr>
            )}
            {countNote && <tr><td className="pr-3 text-gray-600">หมายเหตุ</td><td>{countNote}</td></tr>}
          </tbody>
        </table>
      </div>

      {mode === 'result' && (
        <div className="mb-3 flex gap-6 text-[11px]">
          <span>ตรงกัน: <b>{matched}</b></span>
          <span>มีผลต่าง: <b>{rows.length - matched}</b></span>
          <span>ความถูกต้อง: <b>{rows.length ? ((matched / rows.length) * 100).toFixed(1) : '0'}%</b></span>
          <span>ผลต่างสุทธิ: <b>{netVariance > 0 ? `+${netVariance}` : netVariance}</b> ชิ้น</span>
        </div>
      )}

      <table className="w-full border-collapse">
        <thead>
          <tr className="border-y border-black text-left">
            <th className="py-1.5 pr-1 w-8">#</th>
            <th className="py-1.5 px-1">พิกัด</th>
            <th className="py-1.5 px-1">สินค้า</th>
            {showSystem && <th className="py-1.5 px-1 text-right w-20">ยอดระบบ</th>}
            <th className="py-1.5 px-1 text-center w-24">นับจริง</th>
            {mode === 'sheet' ? (
              <>
                <th className="py-1.5 px-1 text-center w-24">นับซ้ำ</th>
                <th className="py-1.5 pl-1 w-32">หมายเหตุ</th>
              </>
            ) : (
              <th className="py-1.5 pl-1 text-right w-20">ผลต่าง</th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.sku}-${i}`} className="border-b border-gray-300">
              <td className="py-2 pr-1 text-gray-500">{i + 1}</td>
              <td className="py-2 px-1 font-mono font-bold whitespace-nowrap">{r.location}</td>
              <td className="py-2 px-1">{r.sku}</td>
              {showSystem && <td className="py-2 px-1 text-right font-mono">{r.systemQty.toLocaleString()}</td>}
              {mode === 'sheet' ? (
                <>
                  <td className="py-2 px-1"><div className="h-5 border-b border-black" /></td>
                  <td className="py-2 px-1"><div className="h-5 border-b border-dashed border-gray-500" /></td>
                  <td className="py-2 pl-1"><div className="h-5 border-b border-dashed border-gray-500" /></td>
                </>
              ) : (
                <>
                  <td className="py-2 px-1 text-center font-mono font-bold">{r.actualQty}</td>
                  <td className="py-2 pl-1 text-right font-mono font-bold">
                    {r.variance > 0 ? `+${r.variance}` : r.variance}
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-10 grid grid-cols-2 gap-10 text-center" style={{ breakInside: 'avoid' }}>
        {['ผู้ตรวจนับ', 'ผู้ตรวจสอบ / หัวหน้าคลัง'].map(label => (
          <div key={label}>
            <div className="h-10 border-b border-dashed border-black mx-6" />
            <div className="mt-1">{label}</div>
            <div className="text-[10px] text-gray-600">วันที่ ......../......../........</div>
          </div>
        ))}
      </div>
    </div>,
    document.body
  );
}
