package middleware

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
)

const testSecret = "unit-test-secret"

// signToken 直接用 jwt 库签发测试用 token（避免 import auth 造成包循环）
func signToken(t *testing.T, userID int64, roleCode string) string {
	t.Helper()
	c := Claims{UserID: userID, RoleCode: roleCode}
	c.RegisteredClaims = jwt.RegisteredClaims{
		ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		IssuedAt:  jwt.NewNumericDate(time.Now()),
	}
	tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte(testSecret))
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return tok
}

// newProbe 组装一个带探针 handler 的 gin 引擎（T11：中间件纯逻辑可测，不依赖 DB）
func newProbe(t *testing.T, mws ...gin.HandlerFunc) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(mws...)
	r.GET("/probe", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{
			"ok":         true,
			"user_id":    UserIDFromGin(c),
			"role_code":  RoleCodeFromGin(c),
			"tenant_set": TenantSetFromGin(c),
		})
	})
	return r
}

func doGet(r *gin.Engine, path string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

// ---- Auth 中间件 ----

func TestAuth_MissingToken(t *testing.T) {
	r := newProbe(t, Auth(testSecret))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 for missing token, got %d", w.Code)
	}
}

func TestAuth_InvalidToken(t *testing.T) {
	r := newProbe(t, Auth(testSecret))
	if w := doGet(r, "/probe", map[string]string{"Authorization": "Bearer garbage.token.here"}); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 for invalid token, got %d", w.Code)
	}
}

func TestAuth_WrongSecret(t *testing.T) {
	// 用别的密钥签发的 token 必须被拒（签名校验生效）
	c := Claims{UserID: 1, RoleCode: "merchant"}
	c.RegisteredClaims = jwt.RegisteredClaims{ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour))}
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte("other-secret"))
	r := newProbe(t, Auth(testSecret))
	if w := doGet(r, "/probe", map[string]string{"Authorization": "Bearer " + tok}); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 for wrong-secret token, got %d", w.Code)
	}
}

func TestAuth_ValidTokenInjectsClaims(t *testing.T) {
	r := newProbe(t, Auth(testSecret))
	w := doGet(r, "/probe", map[string]string{"Authorization": "Bearer " + signToken(t, 42, "merchant")})
	if w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (body=%s)", w.Code, w.Body.String())
	}
	body := w.Body.String()
	if !strings.Contains(body, `"user_id":42`) || !strings.Contains(body, `"role_code":"merchant"`) {
		t.Fatalf("want user_id=42 & role_code=merchant injected, body=%s", body)
	}
	// 红线 #7：JWT 不含 tenant —— token 放行后 tenant_set 必须仍为空（由 Tenant 中间件查 DB 注入）
	if !strings.Contains(body, `"tenant_set":null`) {
		t.Fatalf("Auth 阶段不应注入 tenant_set（真值须查 PG），body=%s", body)
	}
}

// ---- Tenant 中间件 ----

type fakeTenantLoader struct {
	set []int64
	err error
}

func (f fakeTenantLoader) LoadTenantSet(userID int64, roleCode string) ([]int64, error) {
	return f.set, f.err
}

// authProbe 先套一个"注入 uid"的桩，模拟 Auth 已放行
func withUser(uid int64, role string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set(string(CtxKeyUserID), uid)
		c.Set(string(CtxKeyRoleCode), role)
		c.Next()
	}
}

func TestTenant_NoUserInContext(t *testing.T) {
	r := newProbe(t, Tenant(fakeTenantLoader{set: []int64{1}}))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 when no user in context, got %d", w.Code)
	}
}

func TestTenant_LoaderError(t *testing.T) {
	r := newProbe(t, withUser(1, "merchant"), Tenant(fakeTenantLoader{err: errors.New("db down")}))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusInternalServerError {
		t.Fatalf("want 500 when loader fails, got %d", w.Code)
	}
}

func TestTenant_InjectsTenantSet(t *testing.T) {
	r := newProbe(t, withUser(7, "merchant"), Tenant(fakeTenantLoader{set: []int64{10, 20}}))
	w := doGet(r, "/probe", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), `"tenant_set":[10,20]`) {
		t.Fatalf("want tenant_set [10 20], body=%s", w.Body.String())
	}
}

// ---- RequireRole 中间件 ----

func TestRequireRole_Allowed(t *testing.T) {
	r := newProbe(t, withUser(1, "merchant"), RequireRole("merchant", "mall_admin"))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusOK {
		t.Fatalf("want 200 for allowed role, got %d", w.Code)
	}
}

func TestRequireRole_Forbidden(t *testing.T) {
	r := newProbe(t, withUser(1, "merchant"), RequireRole("supervisor"))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusForbidden {
		t.Fatalf("want 403 for forbidden role, got %d", w.Code)
	}
}

func TestRequireRole_EmptyRoleForbidden(t *testing.T) {
	r := newProbe(t, RequireRole("supervisor"))
	if w := doGet(r, "/probe", nil); w.Code != http.StatusForbidden {
		t.Fatalf("want 403 when no role in context, got %d", w.Code)
	}
}

