# Repository Initialization Guide (task C1 — owner M6, support M5)

One-time steps to create the GitHub repository from this skeleton. Teammates only need [README → Setup](../README.md#2-setup).

## Step 1 — Create the GitHub repository

1. On GitHub: **New repository** → name `tmc-qr-attendance`.
2. Visibility: **Public** (the LMS submission needs a URL the lecturer can open). Use Private only if you will add the lecturer as a collaborator.
3. Do **not** add a README, .gitignore or license (the skeleton already has them).

## Step 2 — Push the skeleton

```bash
cd tmc-qr-attendance
git init -b main                 # skip if the folder is already a Git repository
npm install                      # creates package-lock.json (must be committed: CI uses npm ci)
npm run typecheck && npm test && npm run build   # all three must pass before the first push
git add .
git commit -m "chore: initialize monorepo skeleton (C1)"
git remote add origin https://github.com/<org-or-user>/tmc-qr-attendance.git
git push -u origin main
```

## Step 3 — Configure the repository on GitHub

1. **Settings → Collaborators** → invite the other 5 members with **Write** access.
2. **Settings → Branches → Add branch ruleset** (or classic branch protection) for `main`:
   - Require a pull request before merging, with 1 approval.
   - Require status checks to pass: `build-and-test` (it appears after the first CI run).
   - Block force pushes.
3. **Actions** tab → confirm the first CI run on `main` is green.

## Step 4 — Tell the team

Post in the group chat:

- the repository URL,
- "clone it, run `npm install` and `npm test`, then follow README section 4",
- that **C2 (domain layer, M5) is merged first**; the other modules branch from `main` after it.

## Checklist

- [ ] Repository created and skeleton pushed
- [ ] `package-lock.json` committed
- [ ] 5 collaborators invited
- [ ] `main` protected (PR + 1 approval + CI)
- [ ] First CI run green
- [ ] Team notified
