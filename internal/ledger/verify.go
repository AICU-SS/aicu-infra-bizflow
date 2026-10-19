package ledger

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// VerifySignature 举证层验签（T4 §6，呼应 cane C6）。
//
// 占位算法：PC 雏形用 SHA-256 密钥化哈希模拟 SM2（与 cane lightapp_verify.c 同构）。
// 真机 SM2 合规后替换本函数为国密验签，调用方（service）不变。
//
// pubKeyHex = 验签公钥 hex（cane verify_key[32]）；msg = 待验签报文原文；sigHex = 设备签名 hex。
// 验签通过返回 (true, nil)；pubKeyHex 非法返回 error（调用方据 T4 §5.2 判 ABSENT / bad_key）。
func VerifySignature(pubKeyHex, msg, sigHex string) (bool, error) {
	key, err := hex.DecodeString(pubKeyHex)
	if err != nil {
		return false, fmt.Errorf("ledger: bad pubkey hex: %w", err)
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(msg))
	want := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(want), []byte(sigHex)), nil
}
