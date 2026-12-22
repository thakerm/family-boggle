# Hosting Family Boggle on Your Synology NAS (`https://boggle.thaker.us`)

Because you already have your **`synology-tetrinet`** Cloudflare Tunnel running for `thaker.us`, adding **Family Boggle** takes **under 2 minutes** — no second tunnel needed!

## Step 1: Upload & Extract on Synology
1. Open **File Station** → **`docker`** shared folder.
2. Upload `family-boggle-synology.zip` into `/docker`.
3. Right-click `family-boggle-synology.zip` → **Extract → Extract Here** (creates `/docker/family-boggle`).

## Step 2: Launch in Container Manager
1. Open **Container Manager** → **Project** → **Create**.
2. **Project name:** `family-boggle`
3. **Path:** `/docker/family-boggle`
4. **Source:** `Use existing docker-compose.yml`
5. *(Optional)* In YAML Configurations, set `FAMILY_PASSCODE: your-family-word`.
6. Click **Next → Next → Done**.
   - Test locally at `http://<your-synology-lan-ip>:3001`.

## Step 3: Publish `https://boggle.thaker.us` on Your Existing Tunnel
1. Open **[one.dash.cloudflare.com](https://one.dash.cloudflare.com)** → **Networks → Tunnels** → click **`synology-tetrinet`** → **Configure**.
2. Open **Public Hostname / Published application routes** → click **Add a public hostname**:
   - **Subdomain:** `boggle`
   - **Domain:** `thaker.us`
   - **Service URL:** `http://<your-synology-lan-ip>:3001` *(e.g. `http://192.168.1.50:3001` — your NAS's local IP)*
3. Click **Save**.

`https://boggle.thaker.us` will go live immediately with full HTTPS, encrypted WebSockets (`wss://`), and **working Camera & Microphone for WebRTC Video Chat**!
