'use strict';
/*
 * mvp/lib/insurance-adapter.js —— 保险外域适配器（占位实现 + 可替换）
 *
 * 这两件事本系统不自己做，只保证「有接口、有登记、有闸门」：
 *   1. settleClaim 理赔出账（把钱赔到保单账户）
 *   2. voidOnRefund 退款联动退保（作废保单 + 退保费）
 *
 * 它们将来可能要进另外的保险系统，所以这里只留契约：
 *
 *   adapter.name          string   适配器标识，落库到 insurance_outbox.adapter
 *   adapter.mode          'placeholder' | 'external'
 *   adapter.capabilities  { settleClaim: bool, voidOnRefund: bool }
 *   await adapter.settleClaim(ctx)   -> { ok, code, handled, note?, external_ref? }
 *   await adapter.voidOnRefund(ctx)  -> { ok, code, handled, note?, external_ref?, items?: [...] }
 *
 * handled 的语义是唯一要紧的一条：
 *   handled = true   外部系统真的动手了（钱/保单状态由它改），本系统只记回执；
 *   handled = false  只是登记，本系统不造钱、不改保单终态（默认占位行为）。
 *
 * ctx 形状：
 *   settleClaim  { tenant_id, policy_id, account_id, biz_flow_id, amount_fen, coverage_fen,
 *                  premium_fen, outbox_id, reason }
 *   voidOnRefund { tenant_id, biz_flow_id, refund_id, amount_fen, policies: [{policy_id, account_id,
 *                  premium_fen, outbox_id}] }
 *
 * 接外部系统：设环境变量 BIZFLOW_INSURANCE_ADAPTER=<模块绝对路径>，
 * 该模块需导出 { name, mode, capabilities, settleClaim, voidOnRefund }（或工厂函数 createAdapter()）。
 * 未设置或是占位实现时，本系统只落 insurance_outbox 的 PENDING 记录。
 */

const fs = require('fs');
const path = require('path');

const STUB_NAME = 'stub-local';

function createStubAdapter() {
  return {
    name: STUB_NAME,
    mode: 'placeholder',
    capabilities: { settleClaim: false, voidOnRefund: false },
    async settleClaim() {
      return {
        ok: true, code: 'OK_PLACEHOLDER', handled: false,
        note: '理赔出账不在本系统实现：已登记待外部保险系统处理，钱未动',
      };
    },
    async voidOnRefund() {
      return {
        ok: true, code: 'OK_PLACEHOLDER', handled: false,
        note: '退款退保不在本系统实现：已登记待外部保险系统处理，保单与保费未动',
      };
    },
  };
}

let cached = null;

function loadFromEnv() {
  const p = String(process.env.BIZFLOW_INSURANCE_ADAPTER || '').trim();
  if (!p) return null;
  const abs = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
  if (!fs.existsSync(abs)) {
    return { broken: true, name: `missing:${abs}` };
  }
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const mod = require(abs);
  const inst = typeof mod === 'function' ? mod() : (typeof mod.createAdapter === 'function' ? mod.createAdapter() : mod);
  return inst && typeof inst.settleClaim === 'function' && typeof inst.voidOnRefund === 'function' ? inst : { broken: true, name: `bad-contract:${abs}` };
}

/** 取当前适配器（进程内缓存；测试可 resetAdapter 后重取） */
function getAdapter() {
  if (cached) return cached;
  let inst = null;
  try {
    inst = loadFromEnv();
  } catch (e) {
    inst = { broken: true, name: `load-error:${e && e.message}` };
  }
  if (inst && inst.broken) {
    // 配错了不许静默降级成占位而让人以为已经外发；记下来，调用点会把它写进 outbox 的 note。
    const stub = createStubAdapter();
    stub.name = inst.name;
    stub.mode = 'external-broken';
    stub.broken = true;
    cached = stub;
    return cached;
  }
  cached = inst || createStubAdapter();
  return cached;
}

/** 适配器自述（给 GET /insurance/adapter 用） */
function describeAdapter() {
  const a = getAdapter();
  return {
    name: a.name,
    mode: a.mode || 'placeholder',
    capabilities: a.capabilities || { settleClaim: false, voidOnRefund: false },
    note: a.broken ? '适配器加载失败，已退回占位行为，请检查 BIZFLOW_INSURANCE_ADAPTER' : '占位适配器只登记不外发；接外部系统请设 BIZFLOW_INSURANCE_ADAPTER',
  };
}

function resetAdapter() { cached = null; }

module.exports = { createStubAdapter, getAdapter, describeAdapter, resetAdapter, STUB_NAME };
