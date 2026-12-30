**Last updated: December 30, 2026**

This policy explains what data MC Linker processes when you use the Discord bot, the Discord-Linker plugin or mod, or
the websites mclinker.com and guide.mclinker.com. "We" and "us" means the MC Linker team.

# Who is responsible

MC Linker is run by the MC Linker team from Germany. For anything about your data, email
[info@mclinker.com](mailto:info@mclinker.com) or ask on our support server,
[MC Linker Hub](https://discord.gg/rX36kZUGNK).

# What we store

We only store what the features need. Data is stored when you connect an account, connect a server or change a
setting.

**Your account link** (`/account connect`, `/verify`): your Discord user ID, your Minecraft username and UUID, and
your link settings, such as which servers the link applies to.

**Your DM settings** (`/account dms`): whether DMs from Minecraft are on, and which servers and players you have blocked.

**Linked roles:** if you authorize Discord's linked roles, we store the Discord login tokens needed to update your
linked-role connection. Your Minecraft username is sent to Discord, where it can show on your profile.

**Server connections** (`/connect`): the Discord server ID, the Minecraft server's address and port, a key that lets
the plugin or mod talk to the bot, the channel, role and webhook IDs the features use, and the settings admins choose,
such as chat channels and synced roles. Synced roles record which players have a role.

**Cached server files:** the bot downloads player statistics, advancements and inventories from the connected
Minecraft server, as well as its operator, whitelist and ban lists. Ban lists can contain IP addresses. We keep copies
so commands still work while the server is offline.

**Customize MC Linker:** if you subscribe, we store your Discord user ID and the token of the Discord bot you give us. The
token is kept only on our server, used only to run your bot,
and never shared. Your custom bot keeps its own copy of the data described in this policy. Discord handles the payment,
so we never see your payment details.

**Messages:** in channels set up for the chat bridge or console, the bot reads messages and forwards them between
Discord and Minecraft. It also reads DMs sent to it, such as replies to in-game messages and verification codes.
Messages are forwarded and not stored. We never use message content for advertising or to train AI models.

**Logs and error reports:** to find bugs and stop abuse, the bot writes log files and error reports. They can contain
Discord and Minecraft names and IDs, the command used and the error. They do not contain message content, tokens or passwords.

**Usage statistics:** we keep anonymous counts, such as how often each command runs. Nobody can be identified from
them.

# Why we use it

- To provide the features you asked for, such as linking accounts, bridging chat and showing stats
  ([Art. 6(1)(b) GDPR](https://gdpr-info.eu/art-6-gdpr/)).
- To keep the bot stable and secure, and to fix bugs, through logs and error reports. This is our legitimate interest
  ([Art. 6(1)(f) GDPR](https://gdpr-info.eu/art-6-gdpr/)).

We do not sell your data, show ads or build profiles.

# Who receives data

To make MC Linker work, some data passes to these services:

- **Discord**, which runs the platform the bot works on.
- **Oracle Cloud**, our hosting provider. The bot, database and files are stored on its servers in Germany.
- **Mojang / Microsoft**, to look up Minecraft usernames, UUIDs and skins.
- **GeyserMC**, to look up Bedrock players.
- **minotar.net** and **skinrender.dev**, to draw player heads and skins. They receive a username or UUID.
- **top.gg**, which receives only the number of servers the bot is in.
- **GitHub**, if you donate through GitHub Sponsors. GitHub handles the payment; we see your GitHub name and the amount.
- **Cloudflare**, which hosts our websites (see below).

Discord, Microsoft, GitHub and Cloudflare are based in the USA. Transfers to them are covered by the
[EU-US Data Privacy Framework](https://www.dataprivacyframework.gov/).

# How long we keep it

- Account links, DM settings and linked-role tokens: until you disconnect your account or ask us to delete them.
- Server connections, settings and cached server files: until the server is disconnected or MC Linker is removed from
  the Discord server. A player's cached files are deleted when they disconnect their account.
- Custom bot data: until the subscription ends. We then stop the bot and delete its token, settings and files.
- Log files: 30 days.
- Error reports: 90 days.
- Usage statistics: kept indefinitely, as they cannot identify anyone.

# Deleting your data

- `/account disconnect` removes your account link and your cached player files. `/account manage` shows every link you
  have.
- `/disconnect` removes the server connection, its settings and its cached files.
- Removing MC Linker from your Discord server deletes that server's connection, settings and cached files
  automatically.
- To delete everything we hold about you, including DM settings and linked-role tokens, email
  [info@mclinker.com](mailto:info@mclinker.com). We do it within 30 days.

# Your rights

You can ask us for a copy of your data, to correct or delete it, to restrict how we use it, or to receive it in a
portable format. You can also object to processing based on our legitimate interest. Email
[info@mclinker.com](mailto:info@mclinker.com) and we will answer within 30 days.

You can also complain to a data protection authority, for example the one where you live.

# Websites

mclinker.com and guide.mclinker.com are hosted by Cloudflare. When you visit, Cloudflare processes your IP address and
browser details to deliver the pages and protect them from attacks. The websites use no cookies, analytics or tracking. They
link to other sites, such as Modrinth or GitHub, which have their own privacy policies.

# Changes

We may update this policy when MC Linker changes. Important changes are announced on the support server, and the date
at the top shows the last update.
