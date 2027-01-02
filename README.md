# Client onboarding app

Shows the live state of all servers, main domains and client websites. It can also check and save a list of new clients from Excel. An admin can then create each saved client on its server, and deploy new versions of the client app.

## Where the data comes from

| Information | Source |
|---|---|
| Servers, renewal dates, domains, subdomains, name servers, DNS records | Hostinger API |
| Subscription, trial, contact, removal date | closedcircuit.in billing database (optional) |
| SSL status | The live website, when you press **Check** |

There is no sample data. If a source is not connected, the page says so.

## Run it

1. Copy `.env.example` to `.env` and fill it in.
2. Run `docker compose up -d --build`.
3. Open http://localhost:4000.

### First sign-in

1. Run `docker logs cc_onboard_app` and copy the setup code. A new code is made at every restart until the first admin exists.
2. Open the app, enter the code and create the first admin.
3. Sign in and add everyone else under **Users**.

After changing `.env`, run `docker compose up -d --force-recreate`.

For development: `npm install`, then `npm run dev:server` and `npm run dev:web` in two terminals, and open http://localhost:5180. Run tests with `npm test`.

## On the server

The app runs at https://onboard.closedcircuit.dev on the closedcircuit.in server, in Docker, from `/opt/cc-onboard`. Nginx sits in front with `deploy/nginx.conf`. The app itself only listens on the server's own address 127.0.0.1:4000.

- `.env` there has `COOKIE_SECURE=true`. It holds the key to all client servers, so only root can read it.
- To update: copy the new version to `/opt/cc-onboard` (not `.env`) and run `docker compose up -d --build` there, while no clients are being created or taken offline. A running deployment is not interrupted; the app follows it again afterwards.
- Users, saved clients and the audit log are in the Docker volume `cc-onboard_onboarding_data`. `docker compose down -v` would delete them.
- Work with one copy only. A copy on another computer has its own saved clients and does not see changes made here.

## Users and roles

| | Admin | User |
|---|---|---|
| See servers, domains, websites and the audit log | Yes | Yes |
| Upload, check and save new clients | Yes | Yes |
| Create saved clients on the server | Yes | No |
| Change the vertical name, ISE name and received date of saved clients | Yes | No |
| Remove clients from the saved list, take websites offline | Yes | No |
| Deploy the client app | Yes | No |
| Add users, change roles, reset passwords, turn accounts off | Yes | No |

- A user must replace the password an admin gave them at the first sign-in.
- Users are turned off, not deleted, so the audit log stays complete. The last active admin cannot be turned off.
- A sign-in lasts 8 hours.
- If no admin can sign in, run `docker exec cc_onboard_app node server/reset-password.js <username>`. It prints a temporary password.

Users, roles, permissions, sessions, saved clients and the audit log are tables in one SQLite file (`app.db`), kept in the `onboarding_data` Docker volume. Back up that volume. Passwords are stored only as scrypt hashes.

## Audit log

Everyone who is signed in can read it. It records sign-ins (also failed ones), client checks, saves, creations and removals, deployments, user and password changes, data refreshes, SSL checks, and attempts to do something a role does not allow. Opening a page is not recorded. The app cannot change or delete entries, but someone with access to the server's files could.

## Adding clients from Excel

1. Open **Add clients**, download the template and fill in the client name, WhatsApp number and subdomain name (at most 2,000 rows). The vertical name (the salesperson who brought the client), the ISE name and the received date (dd-mm-yyyy) are optional. A file may also have the columns `Main domain` and `Server`; rows that fill them in keep their place.
2. Upload it, choose one or more servers and main domains, and press **Split the clients**. Only servers in `server/targets.js` can be chosen.
3. Fix any marked rows. If a subdomain name is taken, type a new one or pick a suggested free name.
4. Press **Save clients**. The DNS of those main domains is read again first, in case a name was taken in the meantime. Rows with problems stay on the page.

The split fills one main domain after the other, up to the SSL certificates it can still get. All clients of one main domain in an upload go to the same server: the chosen one with the fewest subdomains at that moment. A name that is taken on one main domain goes to the next one where it is free.

**Add clients** shows only the clients of the current upload. **Saved clients** shows all of them, with search and filters.

A name counts as taken if it has any DNS record, is on the saved list, appears twice in the file, or was used by an earlier client (only when billing is connected).

**Saved clients** can be filtered by the day they were saved or created. **Download Excel** and **Download CSV** give exactly the clients that the filters show, also those further down the page. Bringing a client back online does not change its created date. Clients made before this app have no created date.

The vertical name, ISE name and received date are only for tracking here; the client app does not get them. An admin can change them under **Saved clients**, for one client or with the **Set …** buttons for all clients that the filters show.

The list is the table `saved_clients` in `app.db`. Earlier versions kept it in `onboarding.json`. The first start of this version moves that file into the table and renames it to `onboarding.json.moved-to-database`, which stays as a backup. Columns added later (`ise_name`, `received_date`) are added to an existing table at the next start. To go back to an earlier version, that version needs the file under its old name, and it does not see clients saved since.

Offered are the servers whose Hostinger name ends in `.clients` and those listed in `server/targets.js`. They must be answering on port 443.

## Creating a client

An admin presses **Create** next to a saved client, or the button above the list to create all clients in it. The app first checks that each server can be used (login, Nginx, Certbot, and that the client app is running), then:

1. Adds two DNS records in Hostinger (`name` and `www.name`). It only adds; it stops if a different record exists.
2. Waits until the domain's name servers give the new address.
3. Adds one Nginx file per client and reloads Nginx. If the server has no `server_names_hash` settings, it adds `conf.d/cc-onboard.conf` with larger ones, for long names and many websites.
4. Gets an SSL certificate per client with Certbot (webroot method), which also renews it.
5. When all clients of a server are prepared, adds them and their admins to the client app's `.env` and restarts the client app once. While it restarts, all client websites on that server cannot load data; this takes longer the more clients there are, so use a quiet moment. If the app does not come back, the old settings are restored.
6. Opens the new website and checks the certificate and the client app.

Before it starts, the app checks that Let's Encrypt still allows a new certificate for that main domain, and stops if not. The limit is 50 new certificates per main domain, and one more every 202 minutes. Renewals do not count. The app counts the certificates that the live websites use, so those made outside the app count too. Websites that do not answer cannot be counted; the page says how many.

One run at a time. Clients are prepared in groups of 20, and different servers work at the same time. One failed client does not stop the others, but if a whole group fails, the next groups are not begun. **Stop creating** finishes the clients that were begun and leaves the others waiting. The app asks for at most 280 certificates per server at once and then one every 36 seconds, to stay under the limit of Let's Encrypt (300 in 3 hours).

If a client fails, the list shows why, and **Try again** continues without repeating finished work. Once DNS records were added, the client can no longer be removed from the list.

**Create** only works on servers listed in `server/targets.js`. To add a server, put the public SSH key on it and add its name, SSH fingerprint, folders, port and restart command there.

## Taking a client offline

An admin ticks websites under **Websites**, presses **Take offline** and types OFFLINE. Every website on a server in `server/targets.js` can be chosen, also those made before this app. For each one the app then:

1. Checks that both DNS records only point to the client's server. If not, nothing is changed.
2. On the server: removes the client from the client app's `.env`, sets it to suspended and removes its web addresses in the client app's database, removes its Nginx file, and deletes its certificate. The client app is not restarted.
3. Removes the two DNS records.
4. Checks that the website is gone.

The client's data and files stay, and its name stays reserved: the client app would show the old data to a new client with the same name. **Bring back online** under **Saved clients** creates the website again with the old data; this restarts the client app once. Deleting the data for good is not built yet.

A client is refused if it uses more web addresses, or if it is the client app's default client (`DEFAULT_TENANT_DOMAIN`, or the first client when there is a `DEFAULT_TENANT_ID`): the next restart would bring it back or give its identity to another client.

### Websites made before this app

They are put on the saved list when they are taken offline. The differences:

- **Shared SSL certificate:** a certificate can only be renewed while all its names lead to the server. So the certificate is first issued again without the clients that leave. If that fails, those clients are not changed. It counts as one new certificate for each shared certificate and run, so take many clients offline together.
- **Shared Nginx files:** only the names of these clients are removed. A copy of each changed file is kept on the server in `/var/backups/cc-onboard`.
- **Main domains:** only the website's address records are removed. Mail and other records stay.
- **Bringing back:** the app reads the client's name and mobile number from the client app's `.env` before it removes them. If they are missing there, or Create is not set up for the server, the client cannot be brought back here. Its data is still kept.
- **No data:** if the client app has no data for the website, it can be removed from the saved list afterwards, and its name is free again.

Websites in `keep` in `server/targets.js` can never be taken offline.

### Servers that are set up

| Server | Client app |
|---|---|
| dec21.clients, dec22.clients, dec23.clients, srv1565281.hstgr.cloud | Live, PM2 process `cc-backend` |
| closedcircuit.in | Test copy, see below |
| b2c.clients | Only Take offline: its client app does not start, because its database has too many keys |
| dec2425.clients | Only Take offline: an empty server, so only DNS records are removed |

The path to Node in `server/targets.js` contains its version. Change it there after a Node upgrade on a server.

### Test server

`closedcircuit.in` has a test copy of the client app in `/var/www/cc-client-test`, run by the `cc-client-test` service with its own database. It sends no messages and does not use live billing. Read its login codes on the server with `journalctl -u cc-client-test -n 50`.

The domain `closedcircuit.in` itself is not in this Hostinger account, so use another main domain for tests.

## Deploying the client app

An admin opens **Deployments**, presses **Build with parameters**, chooses the branch, the version and the servers, and types DEPLOY. Nothing is deployed by itself when code is pushed. Servers are updated one after the other; after a failure, the remaining ones keep their version.

| Stage | What happens on the server |
|---|---|
| Check | The client app answers, there is enough memory and disk space, and no file was changed by hand |
| Download | The chosen version is read from GitHub into a separate folder |
| Build | `npm ci` and `npm run build` for the backend and the frontend, with low priority. Clients stay online |
| Backup | The database and the `.env` are saved in `/var/backups/cc-deploy`. The last 10 backups are kept |
| Switch | The new folder takes the place of the live one, with the `.env` files and uploads, and the client app restarts |
| Verify | Every client that answered before must answer again and stay up, and up to five websites must show the new version |

If Switch or Verify fails, the previous folder is put back and the client app restarts again. **The database is not changed back**, because clients may have added data since. If the new version changed the database in a way the old one cannot use, restore the backup by hand.

**Stop** works until the backup is made. A switch is always finished or put back.

- **Which branches:** `branches` in `server/targets.js`. Live servers only accept `production_deployment`; the test server accepts any branch.
- **Database scripts:** the client app changes most of its database when it starts, but does not run the files in `backend/src/migrations`. If a version has files there that the server does not have, the page lists them and an admin must confirm them. The app never runs them. A missing column does not stop the client app from starting, so **Verify does not notice it**.
- **Access to GitHub:** each server uses its own SSH key, so the app has no GitHub password. The branches are read through the server in `readFrom`, in a temporary folder.
- **Lost connection:** the update runs on the server by itself. The app follows its log in `/var/lib/cc-deploy/runs`, also after a restart of the app.
- **At the same time:** one deployment at a time. Creating clients and taking them offline are refused on a server that is being updated, and the other way round.
- `b2c.clients` cannot be updated here until its client app is repaired.

## SSH key

The app has one SSH key for all client servers, kept in `.env`. The billing connection already uses it.

- `SSH_PUBLIC_KEY` goes on every client server, including new ones. It is safe to share.
- `SSH_PRIVATE_KEY_BASE64` stays in `.env`. Anyone who has it can log in to every server with the public key, so never commit, email or message it. Keep a backup in a password manager.
- If the private key leaks, remove the public key from all servers and create a new pair.

## Billing connection

The billing database only accepts connections on its own server, so the app reaches it through an SSH tunnel.

- On the closedcircuit.in server, `onboard-tunnel` is a login that can only open a connection to MySQL. It has no shell.
- In MySQL, `onboard_read` can only read `billing_subscriptions`, `billing_policies` and `billing_customers`.
- If billing is connected but cannot be read, checking and saving new clients stops, because names of earlier clients cannot be checked.

## Removal date rules

| Client | Full access | Download only | Removal date |
|---|---|---|---|
| Trial | Until the trial ends | 2 days | Trial end + 2 days |
| Expired subscription | 7 more days | 2 days | End date + 9 days |
| Cancelled | To be confirmed | To be confirmed | None shown |
| No billing record | - | - | None shown |

These dates are only displayed. Nothing is removed, and the client app does not enforce these rules yet.

## Limits

Hostinger allows 90 requests a minute. It can block an address that asks too much for up to an hour. The app then sends nothing until the block is over, keeps showing the last data it has, and tells the time to try again. A restart forgets this data, so do not restart the app during a block.

- Websites are found from DNS records, so a subdomain that is not a client is also listed.
- Hostinger data is kept for 10 minutes. **Refresh** reads it again.
- Domains whose DNS is managed outside Hostinger are marked as not readable.
