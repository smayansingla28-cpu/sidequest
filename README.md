# Sidequest public launch

Sidequest is a static web app. It uses Supabase for email-code accounts and shared multiplayer data; it does not need a local Python server or Windows launcher.

## 1. Connect Supabase

1. Create a Supabase project.
2. In **SQL Editor**, run `supabase_schema.sql`. It creates the account, friend, direct-message, server, role, community, party, forum, event, and chat tables with row-level security. It also adds those shared activity tables to Supabase Realtime when that publication is available.
3. In **Project Settings → API** (or the project’s **Connect** panel), copy the Project URL and publishable key into `config.js`:

   ```js
   window.SIDEQUEST_CONFIG = {
     url: 'https://YOUR_PROJECT_REF.supabase.co',
     publishableKey: 'sb_publishable_…'
   };
   ```

   A publishable key belongs in a browser app. Never put a service-role or secret key in `config.js`.
4. In **Authentication → URL Configuration**, set the Site URL to the eventual public URL and add that URL to Redirect URLs.
5. In **Authentication → Email Templates**, use the six-digit code variable `{{ .Token }}` in the confirmation email. The app asks people to enter the code on the site.
6. Configure a custom SMTP provider in **Authentication → SMTP Settings** before public sign-ups. The default sender is intended for testing and has strict delivery limits.

## 2. Publish the site

There is no build step. Publish the contents of this folder.

- **Netlify:** upload this `lobby` folder, or copy its contents to your repository root before connecting it. If you keep it inside a larger repository, set Netlify’s Base directory to this folder. `netlify.toml` sets the site root and security headers.
- **GitHub Pages:** put the contents of this folder, including the hidden `.github` folder, at the repository root and push to `main`. The included workflow publishes it. Select **GitHub Actions** as the Pages source.

Once hosting gives you a URL, add it to Supabase’s Site URL and Redirect URLs. Then create an account with an email address you can access and confirm that the email code arrives.

## What works across accounts

- Email-code sign-up and sign-in, profile editing, and friend lookup.
- Direct messages and built-in animated gaming cards.
- Create a server from the **+** button, join a public server from Discover, or invite existing friends.
- Shared server text messages, server membership, owner/admin/moderator roles, and community listings.
- Shared forum posts and replies, server events and RSVPs.
- A shared gaming-party board with open spots and joined rosters.
- Desktop, tablet, and phone layouts; channel right-click actions work on desktop.

## Not connected yet

- Live voice calls, voice-room audio, screen sharing, online presence, and file/image/video uploads need separate media and storage services. These controls are identified as unavailable; they are not simulated as live.
- Interface preferences and a local cache are kept in that browser. Shared conversations, server activity, and party rosters use the connected database.

This folder is prepared for hosting, but it is not online yet. A Supabase project, its email sender setup, and a hosting account are needed to create a public URL.
