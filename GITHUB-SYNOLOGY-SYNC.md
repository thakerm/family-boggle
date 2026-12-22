# Publishing to GitHub & Auto-Syncing to Your Synology NAS

Yes — you can completely eliminate manual `.zip` uploads and rebuilds on your Synology!

## How Automatic Sync Works

1. **You push code from your Mac to GitHub (`git push`).**
2. **GitHub Actions** (`.github/workflows/docker-publish.yml`) automatically runs `npm test`, builds a fresh Synology-ready Docker image, and publishes it to **GitHub Container Registry** (`ghcr.io/<your-username>/family-boggle:latest`) — **100% free**.
3. **Watchtower** on your Synology checks GHCR every 5 minutes, pulls the updated image, and cleanly restarts `family-boggle` (while preserving your `boggle_data` scores volume!).

> **Security note:** `.gitignore` excludes `.env`, `data/`, and `node_modules/` so your `GEMINI_API_KEY` and `FAMILY_PASSCODE` stay strictly on your Synology NAS and are **never** uploaded to GitHub.

---

## Step 1: Create the GitHub Repository & Push from Your Mac

1. Go to [github.com/new](https://github.com/new) and create a repository named **`family-boggle`** (Public or Private — either works; do **not** check "Add a README").
2. Open **Terminal** on your Mac and run:

```bash
cd /Users/mihirthaker/.gemini/antigravity/scratch/family-boggle
git init -b main
git add .
git commit -m "Family Boggle v6: Gemini Flash Audio + Paper Photo Scan"
git remote add origin https://github.com/YOUR_GITHUB_USERNAME/family-boggle.git
git push -u origin main
```

3. Go to your repo's **Actions** tab on GitHub. In ~45 seconds you'll see a green checkmark confirming tests passed and `ghcr.io/YOUR_GITHUB_USERNAME/family-boggle:latest` was published!

---

## Step 2: Make the Container Package Easy for Synology to Pull

- If your repo is **Public**, the container package in **Packages** (right sidebar of your repo) is usually public automatically — verify under **Package settings → Change visibility → Public**.
- *(Optional)* Even if you keep the **source code repo Private**, you can either:
  - Set just the container package visibility to **Public** (no code secrets are inside the image because `.env` is excluded), **OR**
  - Keep the package Private and log in once on Synology via SSH:
    `echo YOUR_GITHUB_PAT | sudo docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin` (with a Classic PAT having `read:packages`).

---

## Step 3: Switch Synology Container Manager to Auto-Sync

1. In Synology **File Station**, open `/docker/family-boggle/.env` and set:
   ```env
   GITHUB_USER=your-lowercase-github-username
   FAMILY_PASSCODE=
   GEMINI_API_KEY=your-google-ai-studio-key
   ```
2. In Synology **Container Manager → Project → family-boggle → YAML Configurations**, paste the contents of `docker-compose.ghcr.yml` (replacing the old `build:` YAML) and click **Save → Build / Start**.

That's it! From now on:
- Whenever we make an edit on your Mac, just run `git add . && git commit -m "update" && git push`.
- Within ~5 minutes, your Synology NAS updates `https://boggle.thaker.us` automatically with zero manual zip uploads or Container Manager clicks.

*(Bonus: You can also add the label `com.centurylinklabs.watchtower.enable=true` to `tetrinet-113` if you push `tetrinet-113` to GitHub too — the same single `family-games-watchtower` container will auto-update both games!)*
