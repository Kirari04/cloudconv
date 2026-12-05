package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"

	"github.com/kirari04/cloudconv/internal/store"
)

const CookieName = "cloudconv_session"

type Service struct {
	store        *store.Store
	cookieSecure bool
}

type SessionUser struct {
	Session *store.Session `json:"-"`
	User    *store.User    `json:"user,omitempty"`
	CSRF    string         `json:"csrfToken,omitempty"`
}

func New(s *store.Store, cookieSecure bool) *Service {
	return &Service{store: s, cookieSecure: cookieSecure}
}

func (a *Service) SetupNeeded(ctx context.Context) (bool, error) {
	hasAdmin, err := a.store.HasAdmin(ctx)
	return !hasAdmin, err
}

func (a *Service) CreateUser(ctx context.Context, email, password, role string) (*store.User, error) {
	return a.createUser(ctx, email, password, role, a.store.CreateUser)
}

func (a *Service) CreateFirstAdmin(ctx context.Context, email, password string) (*store.User, error) {
	return a.createUser(ctx, email, password, "admin", a.store.CreateFirstAdmin)
}

func NormalizeEmail(email string) (string, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email {
		return "", errors.New("valid email is required")
	}
	return email, nil
}

func (a *Service) createUser(ctx context.Context, email, password, role string, save func(context.Context, store.User) error) (*store.User, error) {
	email, err := NormalizeEmail(email)
	if err != nil {
		return nil, err
	}
	if role != "admin" && role != "user" {
		return nil, errors.New("role must be admin or user")
	}
	hash, err := HashPassword(password)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	u := store.User{
		ID:           uuid.NewString(),
		Email:        email,
		PasswordHash: hash,
		Role:         role,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if err := save(ctx, u); err != nil {
		return nil, err
	}
	return &u, nil
}

func HashPassword(password string) (string, error) {
	if len(password) < 8 {
		return "", errors.New("password must be at least 8 characters")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return "", err
	}
	return string(hash), nil
}

func (a *Service) Login(ctx context.Context, w http.ResponseWriter, r *http.Request, email, password, clientIP string) (*SessionUser, error) {
	u, err := a.store.UserByEmail(ctx, strings.TrimSpace(email))
	if err != nil {
		return nil, errors.New("invalid email or password")
	}
	if u.Disabled {
		return nil, errors.New("account is disabled")
	}
	if err := bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(password)); err != nil {
		return nil, errors.New("invalid email or password")
	}
	token := randomToken(32)
	csrf := randomToken(32)
	now := time.Now().UTC()
	session := store.Session{
		ID:        uuid.NewString(),
		TokenHash: HashToken(token),
		UserID:    u.ID,
		CSRFToken: csrf,
		ExpiresAt: now.Add(14 * 24 * time.Hour),
		CreatedAt: now,
		IPAddress: clientIP,
		UserAgent: r.UserAgent(),
	}
	if err := a.store.CreateSession(ctx, session, u.PasswordHash); err != nil {
		return nil, err
	}
	_ = a.store.MarkLogin(ctx, u.ID)
	http.SetCookie(w, a.Cookie(token, session.ExpiresAt))
	return &SessionUser{Session: &session, User: u, CSRF: csrf}, nil
}

func (a *Service) Logout(ctx context.Context, w http.ResponseWriter, r *http.Request) error {
	cookie, err := r.Cookie(CookieName)
	if err == nil && cookie.Value != "" {
		if err := a.store.DeleteSession(ctx, HashToken(cookie.Value)); err != nil {
			return err
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   a.cookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
	return nil
}

func (a *Service) Current(ctx context.Context, r *http.Request) (*SessionUser, error) {
	cookie, err := r.Cookie(CookieName)
	if err != nil || cookie.Value == "" {
		return &SessionUser{}, nil
	}
	session, user, err := a.store.SessionByTokenHash(ctx, HashToken(cookie.Value))
	if errors.Is(err, sql.ErrNoRows) {
		return &SessionUser{}, nil
	}
	if err != nil {
		return nil, err
	}
	if user.Disabled {
		return &SessionUser{}, nil
	}
	return &SessionUser{Session: session, User: user, CSRF: session.CSRFToken}, nil
}

func (a *Service) Cookie(token string, expires time.Time) *http.Cookie {
	return &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		Expires:  expires,
		HttpOnly: true,
		Secure:   a.cookieSecure,
		SameSite: http.SameSiteLaxMode,
	}
}

func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func NewAnonymousToken() (plain, hash string) {
	plain = randomToken(32)
	return plain, HashToken(plain)
}

func randomToken(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}

func ClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			first, _, _ := strings.Cut(forwarded, ",")
			if ip := net.ParseIP(strings.TrimSpace(first)); ip != nil {
				return ip.String()
			}
		}
		if ip := net.ParseIP(strings.TrimSpace(r.Header.Get("X-Real-IP"))); ip != nil {
			return ip.String()
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return host
}
