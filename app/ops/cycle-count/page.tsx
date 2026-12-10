'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import {
  ArrowLeft,
  Save,
  Loader2,
  ClipboardCheck,
  Check,
  AlertTriangle,
  RefreshCw,
  Eye,
  EyeOff,
  Barcode,
  Sparkles,
  MapPin,
  Printer,
  FileText,
} from 'lucide-react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { AmbientBackground } from '@/components/ui/AmbientBackground';
import { getApiUrl } from '@/lib/config';
import { useLanguage } from '@/components/providers/LanguageProvider';
import { toast } from 'react-hot-toast';
import { triggerHaptic } from '@/lib/voiceAssistant';
import CycleCountPrintSheet, { type CycleCountPrintMode } from '@/components/cycle-count/CycleCountPrintSheet';
import AdjustmentApprovalPanel from '@/components/cycle-count/AdjustmentApprovalPanel';

// สินค้าที่เลิกใช้แล้วไม่ต้องนับ — ใช้เกณฑ์เดียวกับหน้า Inventory / Dashboard
const INACTIVE_STATUSES = ['inactive', 'discontinued', 'ยกเลิก', 'เลิกผลิต'];
const isInactiveProduct = (status: unknown) =>
  INACTIVE_STATUSES.includes(String(status ?? '').toLowerCase().trim());

interface CountItem {
  sku: string;
  location: string;
  systemQty: number;
  actualQty: string;
  variance: number;
  status: 'pending' | 'match' | 'variance';
}

export default function CycleCountPage() {
  const { t } = useLanguage();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [products, setProducts] = useState<any[]>([]);
  const [countItems, setCountItems] = useState<CountItem[]>([]);
  const [countDate, setCountDate] = useState(new Date().toISOString().split('T')[0]);
  const [countNote, setCountNote] = useState('');

  // Enterprise Feature: Blind Cycle Count Mode
  const [isBlindCount, setIsBlindCount] = useState(true);
  const [showOnlyVariance, setShowOnlyVariance] = useState(false);

  // Fast Barcode Scan in Count
  const [barcodeInput, setBarcodeInput] = useState('');
  const barcodeRef = useRef<HTMLInputElement>(null);

  // Print: เลือกชนิดเอกสาร แล้วสั่ง window.print() หลัง render เอกสารเสร็จ
  const [printMode, setPrintMode] = useState<CycleCountPrintMode>('sheet');
  const [printRequest, setPrintRequest] = useState(0);

  // Adjustment panel: สาขาปัจจุบัน + สั่งโหลดใหม่หลังบันทึกผลนับ
  const [branchId, setBranchId] = useState('hq');
  const [adjRefresh, setAdjRefresh] = useState(0);
  useEffect(() => {
    setBranchId(new URLSearchParams(window.location.search).get('branchId') || 'hq');
  }, []);
  useEffect(() => {
    if (!printRequest) return;
    const id = window.setTimeout(() => window.print(), 50);
    return () => window.clearTimeout(id);
  }, [printRequest]);
  const handlePrint = (mode: CycleCountPrintMode) => {
    setPrintMode(mode);
    setPrintRequest(n => n + 1);
  };

  // Load products with current stock
  useEffect(() => {
    async function loadProducts() {
      try {
        // ต้องส่ง branchId ไม่งั้น API จะคืนสินค้าของ HQ แทนสาขาที่เปิดอยู่
        const branchId = new URLSearchParams(window.location.search).get('branchId') || 'hq';
        const res = await fetch(getApiUrl(`/api/products?branchId=${encodeURIComponent(branchId)}`));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const data = (Array.isArray(raw) ? raw : []).filter((p: any) => !isInactiveProduct(p.status));
        setProducts(data);

        // Initialize count items (เฉพาะสินค้า active)
        const items: CountItem[] = data.map((p: any) => ({
          sku: p.name,
          location: p.location || '-',
          systemQty: p.stock || 0,
          actualQty: '',
          variance: 0,
          status: 'pending' as const,
        }));
        setCountItems(items);
      } catch (e) {
        console.error('Load products error:', e);
      } finally {
        setLoading(false);
      }
    }
    loadProducts();
  }, []);

  // Update an item's actual count
  const updateActualQty = (sku: string, value: string) => {
    setCountItems(prev =>
      prev.map(item => {
        if (item.sku === sku) {
          const actual = parseInt(value) || 0;
          const variance = actual - item.systemQty;
          let status: 'pending' | 'match' | 'variance' = 'pending';
          if (value !== '') {
            status = variance === 0 ? 'match' : 'variance';
          }
          return { ...item, actualQty: value, variance, status };
        }
        return item;
      })
    );
  };

  // Quick Barcode Scan increment
  const handleBarcodeScan = (e: React.FormEvent) => {
    e.preventDefault();
    if (!barcodeInput.trim()) return;

    const query = barcodeInput.trim().toLowerCase();
    const target = countItems.find(
      i => i.sku.toLowerCase() === query || i.location.toLowerCase() === query
    );

    if (target) {
      const currentVal = parseInt(target.actualQty) || 0;
      updateActualQty(target.sku, (currentVal + 1).toString());
      triggerHaptic('success');
      toast.success(`นับเพิ่ม: ${target.sku} (${currentVal + 1})`);
      setBarcodeInput('');
    } else {
      triggerHaptic('error');
      toast.error(`ไม่พบสินค้าสำหรับโค้ด: ${barcodeInput}`);
      setBarcodeInput('');
    }
  };

  // Calculate summary
  const summary = {
    total: countItems.length,
    counted: countItems.filter(i => i.actualQty !== '').length,
    matches: countItems.filter(i => i.status === 'match').length,
    variances: countItems.filter(i => i.status === 'variance').length,
  };

  // กันกดบันทึกซ้ำด้วยข้อมูลชุดเดิม (จะได้แถวซ้ำใน CycleCount_Log)
  const [lastSavedKey, setLastSavedKey] = useState('');

  // Save cycle count results
  const handleSave = async () => {
    const countedItems = countItems.filter(i => i.actualQty !== '');
    if (countedItems.length === 0) return;
    const branchId = new URLSearchParams(window.location.search).get('branchId') || 'hq';
    const items = countedItems.map(i => ({
      product_name: i.sku,
      location: i.location,
      system_qty: i.systemQty,
      actual_qty: parseInt(i.actualQty, 10),
    }));
    const saveKey = JSON.stringify({ branchId, countDate, countNote, items });
    if (saveKey === lastSavedKey && !window.confirm('ผลนับชุดนี้บันทึกไปแล้ว ต้องการบันทึกซ้ำอีกครั้งใช่ไหม?')) {
      return;
    }

    setSaving(true);
    try {
      const res = await fetch(getApiUrl('/api/cycle-count'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: countDate, note: countNote, branchId, items }),
      });

      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);

      setLastSavedKey(saveKey);
      triggerHaptic('success');
      const saved = result.saved ?? countedItems.length;
      const diff = result.discrepancies ?? 0;
      toast.success(`บันทึก Cycle Count ${saved} รายการเรียบร้อย${!isBlindCount && diff > 0 ? ` (มีผลต่าง ${diff} รายการ)` : ''}`);
      if (result.adjustmentsCreated > 0) {
        toast(`สร้างคำขอปรับยอด ${result.adjustmentsCreated} รายการ รออนุมัติ`, { icon: '⚖️' });
      }
      if (result.adjustmentError) toast.error(result.adjustmentError);
      setAdjRefresh(n => n + 1);
    } catch (e: any) {
      toast.error('Error: ' + e.message);
    } finally {
      setSaving(false);
    }
  };

  const priceBySku = useMemo(
    () => Object.fromEntries(products.map((p: any) => [p.name, Number(p.price) || 0])) as Record<string, number>,
    [products],
  );

  // Filter display
  const displayItems = useMemo(() => {
    return showOnlyVariance ? countItems.filter(i => i.status === 'variance') : countItems;
  }, [countItems, showOnlyVariance]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="w-12 h-12 animate-spin text-teal-600" />
      </div>
    );
  }

  return (
    <div className="relative min-h-screen px-4 py-6 pb-20 sm:px-6 lg:p-8 bg-slate-50">
      <AmbientBackground />

      <div className="max-w-[1500px] mx-auto relative z-10 space-y-6">
        {/* Header */}
        <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}>
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-600 shadow-sm transition-colors hover:bg-teal-50 hover:text-teal-700 mb-4"
          >
            <ArrowLeft className="w-4 h-4" /> กลับ Dashboard
          </Link>

          <div className="relative overflow-hidden rounded-[1.75rem] border border-teal-200 bg-white/90 p-6 shadow-xl shadow-teal-900/5 backdrop-blur-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-teal-500 via-emerald-500 to-amber-500" />
            <div className="flex items-center gap-4">
              <div className="p-4 bg-gradient-to-br from-teal-600 to-emerald-600 rounded-2xl shadow-lg text-white">
                <ClipboardCheck className="w-8 h-8" />
              </div>
              <div>
                <p className="text-[11px] font-black uppercase tracking-[0.2em] text-teal-700">
                  Counting Workstation
                </p>
                <h1 className="text-2xl sm:text-3xl font-black text-slate-950 tracking-tight">
                  Cycle Count & Blind Audit
                </h1>
                <p className="text-slate-500 text-xs mt-0.5">
                  ตรวจนับสต๊อกจริง • โหมด Blind Count ปิดยอดในระบบป้องกันความเอนเอียง • บันทึกผลต่าง (Variance)
                </p>
              </div>
            </div>

            {/* Print + Blind Count Switch */}
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => handlePrint('sheet')}
                disabled={countItems.length === 0}
                className="px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 bg-teal-600 hover:bg-teal-700 text-white shadow-md transition-all disabled:opacity-50"
              >
                <Printer className="w-4 h-4" />
                พิมพ์ใบนับ
              </button>
              {!isBlindCount && (
                <button
                  type="button"
                  onClick={() => handlePrint('result')}
                  disabled={summary.counted === 0}
                  title={summary.counted === 0 ? 'กรอกยอดนับก่อนพิมพ์ผล' : undefined}
                  className="px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 transition-all disabled:opacity-50"
                >
                  <FileText className="w-4 h-4" />
                  พิมพ์ผลนับ
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setIsBlindCount(!isBlindCount);
                  toast.success(isBlindCount ? 'ปิดโหมด Blind (แสดงยอดในระบบ)' : 'เปิดโหมด Blind Count (ซ่อนยอดระบบ)');
                }}
                className={`px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 border transition-all ${
                  isBlindCount
                    ? 'bg-slate-900 text-amber-300 border-slate-800 shadow-md font-black'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {isBlindCount ? <EyeOff className="w-4 h-4 text-amber-400" /> : <Eye className="w-4 h-4" />}
                {isBlindCount ? 'โหมด Blind Count: เปิด (ซ่อนยอด)' : 'โหมดปกติ (แสดงยอด)'}
              </button>
            </div>
          </div>
        </motion.div>

        {/* Summary Cards */}
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="bg-white border border-slate-200 rounded-2xl p-4 text-center shadow-sm">
            <p className="text-2xl sm:text-3xl font-black text-slate-900">{summary.total}</p>
            <p className="text-xs text-slate-500 mt-0.5">สินค้าทั้งหมด</p>
          </div>
          <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 text-center shadow-sm">
            <p className="text-2xl sm:text-3xl font-black text-blue-600">{summary.counted}</p>
            <p className="text-xs text-blue-600 mt-0.5">นับแล้ว</p>
          </div>
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 text-center shadow-sm">
            <p className="text-2xl sm:text-3xl font-black text-emerald-600">
              {isBlindCount ? '🔒' : summary.matches}
            </p>
            <p className="text-xs text-emerald-600 mt-0.5">✓ ตรงกัน</p>
          </div>
          <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4 text-center shadow-sm">
            <p className="text-2xl sm:text-3xl font-black text-rose-600">
              {isBlindCount ? '🔒' : summary.variances}
            </p>
            <p className="text-xs text-rose-600 mt-0.5">⚠ มีผลต่าง</p>
          </div>
        </div>

        {/* Barcode Quick Count Bar */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-md">
          <form onSubmit={handleBarcodeScan} className="flex gap-2">
            <div className="relative flex-1">
              <Barcode className="w-5 h-5 absolute left-3.5 top-2.5 text-slate-400" />
              <input
                ref={barcodeRef}
                type="text"
                placeholder="สแกนบาร์โค้ดสินค้าหรือพิกัด เพื่อเพิ่มยอดนับทีละ 1 (+1)..."
                value={barcodeInput}
                onChange={e => setBarcodeInput(e.target.value)}
                className="w-full pl-11 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium focus:outline-none focus:border-teal-500 focus:bg-white transition-all"
              />
            </div>
            <button
              type="submit"
              className="px-5 py-2 bg-teal-600 hover:bg-teal-700 text-white font-bold rounded-xl text-xs transition-colors"
            >
              สแกนบาร์โค้ด
            </button>
          </form>
        </div>

        {/* Info & Actions */}
        <div className="flex flex-wrap gap-4 items-center justify-between rounded-2xl border border-slate-200 bg-white/90 p-4 shadow-sm backdrop-blur-xl">
          <div className="flex flex-wrap gap-3 items-center">
            <input
              type="date"
              value={countDate}
              onChange={e => setCountDate(e.target.value)}
              className="px-3 py-2 border border-slate-200 rounded-xl bg-slate-50 font-bold text-xs text-slate-700"
            />
            <input
              type="text"
              value={countNote}
              onChange={e => setCountNote(e.target.value)}
              placeholder="หมายเหตุรอบตรวจนับ (ถ้ามี)"
              className="px-3 py-2 border border-slate-200 rounded-xl w-60 bg-slate-50 font-medium text-xs text-slate-700"
            />
          </div>
          <div className="flex items-center gap-2">
            {!isBlindCount && (
              <button
                onClick={() => setShowOnlyVariance(!showOnlyVariance)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all ${
                  showOnlyVariance
                    ? 'bg-rose-100 text-rose-700 border border-rose-200'
                    : 'bg-slate-100 text-slate-600 border border-slate-200'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                แสดงเฉพาะผลต่าง
              </button>
            )}

            <button
              onClick={handleSave}
              disabled={saving || summary.counted === 0}
              className="px-5 py-2 bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-700 hover:to-emerald-700 text-white font-bold rounded-xl text-xs flex items-center gap-2 disabled:opacity-50 transition-all shadow-md"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              บันทึกผลการนับ
            </button>
          </div>
        </div>

        {/* Count Table Container */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-lg"
        >
          {/* Desktop Table */}
          <div className="hidden md:block overflow-x-auto max-h-[60vh]">
            <table className="w-full text-sm">
              <thead className="bg-slate-900 text-white border-b border-slate-800 sticky top-0 text-xs">
                <tr>
                  <th className="text-left px-4 py-3 font-bold text-slate-300 w-1/3">สินค้า</th>
                  <th className="text-left px-4 py-3 font-bold text-slate-300">พิกัดจัดเก็บ</th>
                  <th className="text-right px-4 py-3 font-bold text-slate-300">
                    {isBlindCount ? 'ยอดในระบบ (Blind)' : 'ยอดในระบบ'}
                  </th>
                  <th className="text-center px-4 py-3 font-bold text-slate-300 w-32">นับจริง</th>
                  <th className="text-right px-4 py-3 font-bold text-slate-300">ผลต่าง</th>
                  <th className="text-center px-4 py-3 font-bold text-slate-300">สถานะ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {displayItems.map(item => (
                  <tr key={item.sku} className="hover:bg-slate-50/75 transition-colors">
                    <td className="px-4 py-3 font-bold text-slate-900">{item.sku}</td>
                    <td className="px-4 py-3 text-left">
                      <span className="bg-slate-100 px-2 py-1 rounded text-xs font-mono font-bold text-slate-700 border border-slate-200 inline-flex items-center gap-1">
                        <MapPin className="w-3 h-3 text-teal-600" /> {item.location}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-slate-600">
                      {isBlindCount ? (
                        <span className="text-slate-400 italic">🔒 ซ่อนไว้</span>
                      ) : (
                        item.systemQty.toLocaleString()
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <input
                        type="number"
                        value={item.actualQty}
                        onChange={e => updateActualQty(item.sku, e.target.value)}
                        placeholder="กรอกยอดนับ"
                        className="w-full text-center px-2 py-1.5 border border-slate-200 rounded-lg font-mono font-bold text-xs focus:border-teal-500 focus:bg-teal-50/20"
                      />
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-bold ${
                        isBlindCount
                          ? 'text-slate-400'
                          : item.variance > 0
                          ? 'text-emerald-600'
                          : item.variance < 0
                          ? 'text-rose-600'
                          : 'text-slate-400'
                      }`}
                    >
                      {isBlindCount ? (
                        <span className="text-slate-400">🔒</span>
                      ) : item.actualQty !== '' ? (
                        item.variance > 0 ? (
                          `+${item.variance}`
                        ) : (
                          item.variance
                        )
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {item.actualQty !== '' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-blue-100 text-blue-800 rounded-full text-xs font-bold">
                          <Check className="w-3 h-3" /> นับแล้ว
                        </span>
                      ) : (
                        <span className="text-slate-400 text-xs">รอนับ</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List */}
          <div className="block md:hidden space-y-3 max-h-[60vh] overflow-y-auto p-3">
            {displayItems.map(item => (
              <div
                key={item.sku}
                className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm space-y-3"
              >
                <div className="flex justify-between items-start gap-2">
                  <div className="font-bold text-slate-900 text-sm">{item.sku}</div>
                  <div>
                    {item.actualQty !== '' ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-blue-100 text-blue-800 rounded-full text-xs font-bold">
                        <Check className="w-3 h-3" /> นับแล้ว
                      </span>
                    ) : (
                      <span className="text-slate-400 text-xs bg-slate-100 px-2.5 py-0.5 rounded-full font-bold">
                        รอนับ
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex gap-2 items-center text-xs text-slate-500">
                  <span className="bg-slate-100 px-2 py-0.5 rounded font-mono font-bold border border-slate-200 text-slate-700">
                    📍 {item.location}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 items-center">
                  <div>
                    <span className="text-[10px] text-slate-400 block font-bold">
                      {isBlindCount ? 'ยอดในระบบ (Blind)' : 'ยอดในระบบ'}
                    </span>
                    <span className="font-bold text-slate-700 text-sm">
                      {isBlindCount ? '🔒 ซ่อนไว้' : item.systemQty.toLocaleString()}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-400 block font-bold">นับจริง (Actual)</span>
                    <input
                      type="number"
                      value={item.actualQty}
                      onChange={e => updateActualQty(item.sku, e.target.value)}
                      placeholder="กรอกยอด"
                      className="w-full text-center px-2 py-1.5 border border-slate-200 rounded-lg bg-slate-50 font-bold text-slate-800 text-sm focus:border-teal-500 focus:bg-white"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </motion.div>

        {/* ซ่อนในโหมด Blind เพราะตารางนี้โชว์ยอดระบบและผลต่าง */}
        {!isBlindCount && (
          <AdjustmentApprovalPanel
            branchId={branchId}
            refreshKey={adjRefresh}
            priceBySku={priceBySku}
          />
        )}
      </div>

      <CycleCountPrintSheet
        mode={printMode}
        items={countItems}
        countDate={countDate}
        countNote={countNote}
        blind={isBlindCount}
      />
    </div>
  );
}
