package router

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"go.uber.org/zap"

	"bizflow/internal/middleware"
)

const testSecret = "router-test-secret"

// newTestRouter 组装路由：handler 全部传 nil——被测路径要么在中间件层被 abort，
// 要么只校验"路由已注册"，不触发 handler，故 nil 是安全的。
func newTestRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	return New(
		zap.NewNop(),
		testSecret,
		nil, // tenantLoader=nil → Tenant 中间件不装载（生产由 main 注入）
		nil, nil, nil, nil, nil, nil,
	)
}

func signToken(t *testing.T, userID int64, role string) string {
	t.Helper()
	c := middleware.Claims{UserID: userID, RoleCode: role}
	c.RegisteredClaims = jwt.RegisteredClaims{ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour))}
	tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte(testSecret))
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return tok
}

func do(r *gin.Engine, method, path, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

// TestRouter_ProtectedRoutesRegistered 校验端点暴露面（T4 §4 注册的两个见证端点 + 业务端点）
func TestRouter_ProtectedRoutesRegistered(t *testing.T) {
	r := newTestRouter()
	want := map[string]string{
		"/health":                               "GET",
		"/api/auth/login":                       "POST",
		"/api/devices/init":                     "POST",
		"/api/reconcile/query":                  "POST",
		"/api/ledger/ingest":                    "POST",
		"/api/transactions":                     "GET",
		"/api/transactions/:biz_flow_id":        "GET",
		"/api/supervisor/devices/:id/lifecycle": "GET",
	}
	got := map[string]string{}
	for _, rt := range r.Routes() {
		got[rt.Path] = rt.Method
	}
	for p, m := range want {
		if got[p] != m {
			t.Fatalf("route %s: want method %s, got %q (registered routes: %v)", p, m, got[p], got)
		}
	}
}

// TestRouter_BusinessRouteRequiresJWT 业务端点无 token → 401（Auth 中间件拦截）
func TestRouter_BusinessRouteRequiresJWT(t *testing.T) {
	r := newTestRouter()
	if w := do(r, "GET", "/api/transactions?tenant_id=1", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 without token, got %d", w.Code)
	}
}

// TestRouter_SupervisorRequiresRole 监管端点：角色不符 → 403（RequireRole 拦截，handler 不被触发）
func TestRouter_SupervisorRequiresRole(t *testing.T) {
	r := newTestRouter()
	tok := signToken(t, 1, "merchant")
	if w := do(r, "GET", "/api/supervisor/devices/DEV_A/lifecycle", tok); w.Code != http.StatusForbidden {
		t.Fatalf("want 403 for merchant on supervisor route, got %d", w.Code)
	}
}

// TestRouter_SupervisorNoToken 监管端点无 token → 401
func TestRouter_SupervisorNoToken(t *testing.T) {
	r := newTestRouter()
	if w := do(r, "GET", "/api/supervisor/devices/DEV_A/lifecycle", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("want 401 without token, got %d", w.Code)
	}
}

// TestRouter_HealthNoAuth 健康检查不应要求鉴权（返回需到达 handler；此处仅断言"未被 Auth 401"）
// 注：handler 为 nil 时会 panic，由 Recover 中间件兜底为 500，故此处断言 !=401 即可证明未套 Auth。
func TestRouter_HealthNoAuth(t *testing.T) {
	r := newTestRouter()
	w := do(r, "GET", "/health", "")
	if w.Code == http.StatusUnauthorized {
		t.Fatal("health 不应被鉴权拦截")
	}
}
