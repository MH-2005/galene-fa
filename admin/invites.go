package admin

import (
	crand "crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/jech/galene/group"
	"github.com/jech/galene/token"
)

type InviteDTO struct {
	Token       string     `json:"token"`
	Group       string     `json:"group"`
	Username    string     `json:"username,omitempty"`
	Permissions []string   `json:"permissions"`
	Expires     *time.Time `json:"expires,omitempty"`
	IssuedAt    *time.Time `json:"issuedAt,omitempty"`
	IssuedBy    string     `json:"issuedBy,omitempty"`
	JoinURL     string     `json:"joinUrl"`
}

type inviteCreateReq struct {
	Group        string `json:"group"`
	Username     string `json:"username"`
	Role         string `json:"role"`
	ExpiresHours int    `json:"expiresHours"`
}

func toInviteDTO(tok *token.Stateful, base string) InviteDTO {
	dto := InviteDTO{
		Token:       tok.Token,
		Group:       tok.Group,
		Permissions: append([]string(nil), tok.Permissions...),
		Expires:     tok.Expires,
		IssuedAt:    tok.IssuedAt,
		JoinURL:     fmt.Sprintf("%s/group/%s/?token=%s", base, tok.Group, tok.Token),
	}
	if tok.Username != nil {
		dto.Username = *tok.Username
	}
	if tok.IssuedBy != nil {
		dto.IssuedBy = *tok.IssuedBy
	}
	return dto
}

func (m *Manager) ListInvites(slug string, r *http.Request) ([]InviteDTO, error) {
	if slug != "" {
		if err := ValidateSlug(slug); err != nil {
			return nil, err
		}
	}
	list, _, err := token.List(slug)
	if err != nil {
		return nil, err
	}
	base := m.baseURL(r)
	now := time.Now()
	out := make([]InviteDTO, 0, len(list))
	for _, t := range list {
		if t.Expires != nil && now.After(*t.Expires) {
			continue
		}
		out = append(out, toInviteDTO(t, base))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IssuedAt == nil || out[j].IssuedAt == nil {
			return out[i].Token < out[j].Token
		}
		return out[i].IssuedAt.After(*out[j].IssuedAt)
	})
	return out, nil
}

func (m *Manager) CreateInvite(req inviteCreateReq, r *http.Request) (InviteDTO, error) {
	slug := strings.TrimSpace(req.Group)
	if err := ValidateSlug(slug); err != nil {
		return InviteDTO{}, err
	}
	role := strings.TrimSpace(req.Role)
	if role == "" {
		role = "message"
	}
	if !validRole(role) {
		return InviteDTO{}, errors.New("نقش لینک دعوت نامعتبر است")
	}
	hours := req.ExpiresHours
	if hours <= 0 {
		hours = 24
	}
	if hours > 720 {
		return InviteDTO{}, errors.New("مدت اعتبار لینک دعوت نمی‌تواند بیشتر از ۷۲۰ ساعت (۳۰ روز) باشد")
	}

	desc, err := group.GetDescription(slug)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return InviteDTO{}, ErrNotFound
		}
		return InviteDTO{}, err
	}

	var usernamePtr *string
	if u := strings.TrimSpace(req.Username); u != "" {
		if err := ValidateUsername(u); err != nil {
			return InviteDTO{}, err
		}
		if _, exists := desc.Users[u]; exists {
			return InviteDTO{}, errors.New("این نام کاربری در کلاس وجود دارد")
		}
		if g := group.Get(slug); g != nil && g.UserExists(u) {
			return InviteDTO{}, errors.New("این نام کاربری در کلاس وجود دارد")
		}
		usernamePtr = &u
	}

	buf := make([]byte, 12)
	if _, err := crand.Read(buf); err != nil {
		return InviteDTO{}, err
	}
	rawTok := base64.RawURLEncoding.EncodeToString(buf)
	now := time.Now().UTC()
	exp := now.Add(time.Duration(hours) * time.Hour)
	issuer := "admin"
	m.mu.RLock()
	if m.admin != nil {
		issuer = m.admin.Username
	}
	m.mu.RUnlock()

	perms := mustPermissions(role)
	st := &token.Stateful{
		Token:       rawTok,
		Group:       slug,
		Username:    usernamePtr,
		Permissions: perms.Permissions(desc),
		Expires:     &exp,
		IssuedAt:    &now,
		IssuedBy:    &issuer,
	}
	saved, err := token.Update(st, "")
	if err != nil {
		return InviteDTO{}, err
	}
	return toInviteDTO(saved, m.baseURL(r)), nil
}

func (m *Manager) DeleteInvite(rawTok string) error {
	tok := strings.TrimSpace(rawTok)
	if tok == "" || strings.ContainsAny(tok, "/\\\x00") {
		return ErrNotFound
	}
	_, etag, err := token.Get(tok)
	if err != nil {
		return err
	}
	return token.Delete(tok, etag)
}
