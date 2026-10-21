import hashlib, struct

# ---- 复刻 cane 设备侧输入域 (lightapp_witness.c: wit_build_input) ----
# prev(32) ‖ seq(4 BE) ‖ ts(8 BE) ‖ trust(4 BE) ‖ len(4 BE) ‖ payload(len)
CANE_GENESIS_LABEL = b"AICU-CANE-WITNESS-GENESIS/2"

def cane_genesis():
    return hashlib.sha256(CANE_GENESIS_LABEL).digest()

def cane_hash(prev, seq, ts_ms, trust, payload):
    assert len(prev) == 32
    buf = bytearray()
    buf += prev
    buf += struct.pack(">I", seq)
    buf += struct.pack(">Q", ts_ms)
    buf += struct.pack(">I", trust)
    buf += struct.pack(">I", len(payload))
    buf += payload
    return hashlib.sha256(bytes(buf)).digest()

# ---- 复刻 bizflow 云端输入域 (ledger.go: ComputeRecordHash) ----
def put_hash(buf, s):
    if s:
        buf += bytes.fromhex(s)

def bizflow_hash(prev_hex, version, seq, ts_uptime, ts_utc, clock_trust, rec_len,
                 impl_id, build_tag, config_hex, biz_flow_id, client_req_id,
                 amount_fen, pay_type, flow_state, txn_result):
    buf = bytearray()
    put_hash(buf, prev_hex)
    buf += struct.pack(">B", version)
    buf += struct.pack(">I", seq)
    buf += struct.pack(">Q", ts_uptime)
    buf += struct.pack(">q", ts_utc)          # putI64 = putU64(uint64(v))
    buf += struct.pack(">B", clock_trust)
    buf += struct.pack(">I", rec_len)
    buf += struct.pack(">B", impl_id)
    buf += build_tag.encode()                  # 无长度前缀的字符串
    put_hash(buf, config_hex)
    buf += biz_flow_id.encode()
    buf += client_req_id.encode()
    buf += struct.pack(">q", amount_fen)
    buf += pay_type.encode()
    buf += flow_state.encode()
    buf += txn_result.encode()
    return hashlib.sha256(bytes(buf)).digest()

prev = cane_genesis()
payload = bytes(range(16))
cane_hx = cane_hash(prev, 1, 1000, 1, payload).hex()

bf_hx = bizflow_hash(prev.hex(), 1, 1, 1000, 1700000000000, 1, 0,
                     3, "bf20261021", "", "BF123", "CR456", 500,
                     "wechat", "paid", "ok").hex()

print("=== 断裂点 1/3/4：输入域构成 / trust 宽度 / payload 序列化 → 哈希不一致 ===")
print("cane 域哈希   :", cane_hx)
print("bizflow 域哈希:", bf_hx)
print("一致?         :", cane_hx == bf_hx)
print()
print("=== 断裂点 2：genesis 标签不同 ===")
bizflow_genesis = hashlib.sha256(b"device-ABC" + b"genesis").hexdigest()
print("cane genesis   (固定域标签):", cane_genesis().hex())
print("bizflow genesis(设备相关)  :", bizflow_genesis)
print("一致?                    :", cane_genesis().hex() == bizflow_genesis)
