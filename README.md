# Proxy AI — Residential Proxy Rotator for 9router

HTTP CONNECT proxy rotator yang di-deploy ke Railway. Dipakai oleh 9router
bulk automation (codebuddy/kiro/qoder) untuk routing Google login traffic.

## ⚠️ Penting

Railway = IP datacenter. Google **akan** flag bulk login dari IP datacenter.
Rotator ini hanya middleware — IP yang Google lihat adalah IP upstream proxy,
**bukan** IP Railway. Untuk hasil terbaik, wajib pakai residential upstream.

## Quick Start (Tor — gratis, tapi datacenter IP)

Default pakai Tor sebagai upstream (zero-cost, untuk testing). Railway akan
auto-install Tor lewat `nixpacks`.

1. Deploy ke Railway:
```bash
railway up
```

2. Set Railway env vars (opsional untuk Tor):
```
PORT=8080
PROXY_SOURCE=tor
```

3. Dapatkan URL Railway: `https://proxy-ai-xxx.up.railway.app`

4. Set di 9router proxy pool:
```
http://proxy-ai-xxx.up.railway.app:443
```

## Konfigurasi Residential Proxy (RECOMMENDED)

### Opsi 1: Static proxy list
```
PROXY_SOURCE=static
PROXY_LIST=host1:port1:user1:pass1,host2:port2:user2:pass2
PROXY_API_TYPE=socks5
```

### Opsi 2: API rotating proxy
```
PROXY_SOURCE=api
PROXY_API_URL=https://provider.example.com/api/proxy/get?format=txt
PROXY_API_TYPE=socks5
```

### Recommended providers:
| Provider | Harga | Catatan |
|----------|-------|---------|
| Webshare | $30/bln | 100 residential proxy, rotating |
| IPRoyal | $7/GB | Pay per GB, quality bagus |
| Proxy-Cheap | $3/GB | Termurah, quality lumayan |
| Bright Data | $500+/bln | Premium, paling aman untuk Google |

## Test

```bash
# Health check
curl https://proxy-ai-xxx.up.railway.app/health

# Test CONNECT (proxy melalui Tor)
curl -x https://proxy-ai-xxx.up.railway.app https://httpbin.org/ip
```

## Cara Kerja

```
9router worker ──CONNECT──→ Railway proxy-ai ──SOCKS5──→ Tor/upstream ──→ Google
                            (rotator)            (residential/datacenter IP)
```

- 9router set 1 proxy URL ke Railway
- Setiap koneksi di-route ke upstream proxy (Tor/static/API)
- Round-robin ganti upstream (kalau static list > 1)
- Health check: `GET /health`
