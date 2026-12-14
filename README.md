# APK Bazaar — Play Store Style APK Distribution Portal

Node.js + Express + Multer + JSON file database (`data/apps.json`) par bana Android APK Store aur Admin Panel.

## Features
- **Public Store (`/`)**: Search bar, category chips (`All`, `Games`, `Tools`, `Social`, `Education`, `Entertainment`, `Productivity`, `Finance`, `Other`), responsive grid, hash routing (`#/app/:id`), horizontal screenshots scroll, description, What's New, aur `/download/:id` counter ke saath.
- **Admin Panel (`/admin.html`)**: `ADMIN_USER`, `ADMIN_PASS`, `SECRET` se HMAC-signed `HttpOnly` cookie session (12 ghante), `XMLHttpRequest` upload progress bar, apps table with View / Edit / Delete.
- **Security**: Direct `.apk` aur `/uploads/*` access blocked (`403`), timing-safe password check, magic-byte file verification, HTML escaping, aur public API me koi internal filename expose nahi hota.

---

## 1. Local Setup aur Run Karne ke Steps

```bash
npm install
```

`.env` file banayein (ya `.env.example` copy karein):

```env
PORT=3000
ADMIN_USER=admin
ADMIN_PASS=ApnaStrongPassword123
SECRET=kam-se-kam-32-character-ka-random-secret-key
```

Server start karein:

```bash
npm start
```

- Public Store: `http://localhost:3000/`
- Admin Panel: `http://localhost:3000/admin.html`

---

## 2. Production Deploy (PM2 + Nginx + HTTPS + 500MB Upload)

### A. PM2 se Node App Run Karein

```bash
npm install -g pm2
pm2 start server.js --name apk-bazaar
pm2 save
pm2 startup
```

### B. Nginx Reverse Proxy (`client_max_body_size` 500MB+ ke liye)

`/etc/nginx/sites-available/apk-bazaar` banayein:

```nginx
server {
    listen 80;
    server_name apnadomain.com;

    # 500 MB APK + icons/screenshots upload ke liye zaroori
    client_max_body_size 512M;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable aur reload karein:

```bash
sudo ln -s /etc/nginx/sites-available/apk-bazaar /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

### C. Free HTTPS (Let's Encrypt Certbot)

```bash
sudo apt install certbot python3-certbot-nginx -y
sudo certbot --nginx -d apnadomain.com
```

Certbot automatic HTTPS redirect aur auto-renewal configure kar dega. Kyunki `server.js` me `app.set('trust proxy', 1)` aur `X-Forwarded-Proto` check hai, HTTPS par `HttpOnly; Secure` session cookies automatically kaam karengi.
