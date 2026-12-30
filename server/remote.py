# Runs on a client server as root, sent over SSH by server/create.js: python3 - <step>
# create.js puts one line in front of this file: SETTINGS = '<settings in base64>'
# Every step can be repeated safely. A problem with everything is printed as "PROBLEM: <text>",
# a problem with one client as "FAILED <web address>: <text>", and "DONE" means the step finished.
import base64, fcntl, glob, json, os, re, shutil, socket, subprocess, sys, time, urllib.error, urllib.request

MARK = '# Managed by the client onboarding app'
step = sys.argv[1]
s = json.loads(base64.b64decode(SETTINGS))
SITES = s.get('nginxDir', '/etc/nginx')
CERTIFICATES = s.get('certificateDir', '/etc/letsencrypt/live')
ACCOUNTS = '/etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org/directory/*'
CHALLENGES = '/var/www/cc-onboard-acme'
# Linux cannot start any program while one setting is 128 KB or longer.
LONGEST_SETTING = 125_000


def stop(message):
    print('PROBLEM: ' + message)
    sys.exit(1)


def failed(client, message):
    print(f"FAILED {client['host']}: {message}")


def run(*command, timeout=60, env=None):
    try:
        return subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        # Returned as a failure, so each step can still undo its own change.
        return subprocess.CompletedProcess(command, 124, f'too many seconds: {command[0]} was stopped after {timeout}')


# Checked by the app already. Checked again here because this runs as root.
for item in s['clients']:
    if not re.fullmatch(r'[a-z0-9-]+(\.[a-z0-9-]+)+', item['host']):
        stop('The web address is not valid')
    # Older websites can be taken offline without knowing whose they are.
    if step in ('look', 'offline'):
        continue
    if not re.fullmatch(r'[6-9]\d{9}', item['mobile']) or not item['admin'] or re.search(r'[,;=|"\'`$\\<>#\x00-\x1f]', item['admin']):
        stop('The client name or mobile number is not valid')

if step != 'web':  # Only a quick look, so it does not wait for other work.
    lock = open('/run/lock/cc-onboard.lock', 'w')
    fcntl.flock(lock, fcntl.LOCK_EX)


def available(host):
    return f'{SITES}/sites-available/cc-client-{host}.conf'


def enabled(host):
    return f'{SITES}/sites-enabled/cc-client-{host}.conf'


def read(path):
    with open(path) as file:
        return file.read()


def write(path, text):
    with open(path, 'w') as file:
        file.write(text)


def http_site(host, rest):
    return f'''server {{
    listen 80;
    server_name {host} www.{host};

    # Let's Encrypt looks here, also at every renewal.
    location ^~ /.well-known/acme-challenge/ {{
        root {CHALLENGES};
    }}

    location / {{
        {rest}
    }}
}}
'''


def https_site(host):
    options = '/etc/letsencrypt/options-ssl-nginx.conf'
    extra = f'\n    include {options};' if os.path.exists(options) else ''
    return f'''
server {{
    listen 443 ssl;
    server_name {host} www.{host};
    ssl_certificate {CERTIFICATES}/{host}/fullchain.pem;
    ssl_certificate_key {CERTIFICATES}/{host}/privkey.pem;{extra}
    root {s['webRoot']};
    index index.html;
    client_max_body_size 100M;

    location / {{
        try_files $uri $uri/ /index.html;
    }}

    location ~ ^/(api|uploads|socket\\.io)/ {{
        proxy_pass http://127.0.0.1:{s['port']};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }}
}}
'''


def nginx_accepts():
    return run('nginx', '-t').returncode == 0


def reload_nginx():
    if run('systemctl', 'reload', 'nginx').returncode:
        stop('Nginx could not be reloaded')


def web():
    """Only reads. Is Nginx fine, and closed only because there is no website left?"""
    if run('systemctl', 'is-active', '--quiet', 'nginx').returncode:
        stop('Nginx is not running')
    settings = run('nginx', '-T')
    if settings.returncode:
        stop('Nginx has a problem in its settings')
    if re.search(r'^[^#\n]*\blisten\s', settings.stdout, re.M):
        stop('Nginx has websites but does not answer')


def check():
    if not nginx_accepts():
        stop('Nginx already has a problem on this server, so nothing was changed')
    if run('certbot', '--version').returncode:
        stop('Certbot is not installed on this server')
    if len(glob.glob(ACCOUNTS)) != 1:
        # With none or several, Certbot asks a question that nobody can answer here.
        stop("Certbot needs exactly one Let's Encrypt account on this server")
    if not os.path.isdir(s['webRoot']):
        stop('The website files of the client app were not found on this server')
    add_to_settings(read(s['envFile']), [])
    for attempt in range(3):
        if health(s['clients'][0]['host']) is not None:
            return
        time.sleep(2)
    stop('The client app is not running on this server')


def apply_sites(clients, change, undo, refused='Nginx did not accept this website, so it was switched off again'):
    """
    Changes the Nginx files of several clients with one check. If Nginx refuses, finds out whose file it is.
    Returns the clients whose change was accepted.
    """
    accepted = clients
    for client in clients:
        change(client)
    if not nginx_accepts():
        for client in clients:
            undo(client)
        accepted = []
        for client in clients:
            change(client)
            if not nginx_accepts():
                # Never leave a file behind that would stop Nginx from restarting.
                undo(client)
                failed(client, refused)
            else:
                accepted.append(client)
    reload_nginx()
    return accepted


def nginx():
    os.makedirs(CHALLENGES, exist_ok=True)
    before = run('nginx', '-T')
    if before.returncode:
        stop('Nginx already has a problem on this server, so nothing was changed')
    names = {name for line in re.findall(r'^[^#\n]*?\bserver_name\s+([^;]+);', before.stdout, re.M) for name in line.split()}

    # Nginx's own defaults are too small for long names and for many websites.
    tuning = f'{SITES}/conf.d/cc-onboard.conf'
    lines = [f'{key} {value};' for key, value in (('server_names_hash_bucket_size', 128), ('server_names_hash_max_size', 16384))
             if not re.search(rf'^\s*{key}\s', before.stdout, re.M)]
    if lines and not os.path.exists(tuning):
        write(tuning, '\n'.join([MARK, *lines, '']))
        if not nginx_accepts():
            os.unlink(tuning)

    new = []
    for client in s['clients']:
        host = client['host']
        if os.path.exists(available(host)):
            if MARK not in read(available(host)):
                failed(client, f'{available(host)} exists but was not made by this app')
                continue
        elif host in names or f'www.{host}' in names:
            failed(client, 'Nginx on this server already has a website with this address')
            continue
        else:
            write(available(host), MARK + '\n' + http_site(host, 'return 404;'))
        if not os.path.lexists(enabled(host)):
            new.append(client)
    if new:
        apply_sites(new, lambda c: os.symlink(available(c['host']), enabled(c['host'])), lambda c: os.unlink(enabled(c['host'])))


def ssl():
    host = s['clients'][0]['host']
    # Not "--nginx": that reads every website first, which takes most of a minute with 1,300 of them.
    result = run('certbot', 'certonly', '--webroot', '-w', CHALLENGES, '--non-interactive', '--agree-tos', '--keep-until-expiring',
                 '--deploy-hook', 'systemctl reload nginx', '--cert-name', host, '-d', host, '-d', f'www.{host}', timeout=240)
    if result.returncode:
        details = [line.strip() for line in result.stdout.splitlines() if 'Detail:' in line or 'too many' in line.lower()]
        stop('No SSL certificate was issued. ' + (details[0][:250] if details else 'See /var/log/letsencrypt/letsencrypt.log on the server'))


def https():
    old = {c['host']: read(available(c['host'])) for c in s['clients']}
    new = [c for c in s['clients'] if 'ssl_certificate' not in old[c['host']]]

    def change(client):
        host = client['host']
        write(available(host), MARK + '\n' + http_site(host, 'return 301 https://$host$request_uri;') + https_site(host))

    if new:
        apply_sites(new, change, lambda c: write(available(c['host']), old[c['host']]))


def with_lists(text):
    """The client app settings with an empty line for each list of clients that is not there yet."""
    for key in ('DEFAULT_TENANT_DOMAINS', 'TENANT_SUPER_ADMINS'):
        # Any other way to write it counts as there: a second line would replace the first one.
        if not re.search(rf'^\s*(export\s+)?{key}\s*[=:]', text, re.M):
            text = f"{text}{'' if text.endswith(chr(10)) or not text else chr(10)}{key}=\n"
    return text


def put(text, key, line):
    """Replaces the line of a setting, never a comment that looks like it."""
    return re.sub(rf'^{key}=.*$', lambda found: line, text, count=1, flags=re.M)


def setting(text, key, separator):
    """One line of the client app settings that holds a list: the line, its quotes and its entries."""
    lines = re.findall(rf'^{key}=.*$', text, re.M)
    if len(lines) != 1:
        stop(f'{key} must be in the client app settings exactly once, but was found {len(lines)} times')
    value = lines[0].split('=', 1)[1].strip()
    quote = value[0] if len(value) > 1 and value[0] in '"\'' and value[-1] == value[0] else ''
    return quote, [part.strip() for part in value.strip(quote or None).split(separator) if part.strip()]


def add_to_settings(text, clients):
    """Returns the new settings and the clients that are in them."""
    text = with_lists(text)
    domain_quote, domains = setting(text, 'DEFAULT_TENANT_DOMAINS', ',')
    admin_quote, admins = setting(text, 'TENANT_SUPER_ADMINS', ';')
    known = {part.lower() for part in domains}
    owners = {part.split('=', 1)[0].strip().lower(): part.split('=', 1)[-1].strip() for part in admins}
    added = []
    for client in clients:
        host, owner = client['host'], f"{client['admin']},{client['mobile']}"
        if owners.get(host, owner) != owner:
            failed(client, 'The client app already has a different admin for this address')
            continue
        if host not in known:
            domains.append(host)
        if host not in owners:
            admins.append(f'{host}={owner}')
        added.append(client)

    for key, quote, separator, entries in (('DEFAULT_TENANT_DOMAINS', domain_quote, ',', domains),
                                           ('TENANT_SUPER_ADMINS', admin_quote, ';', admins)):
        # Left exactly as it is when nothing is new.
        if added and len(entries) != len(setting(text, key, separator)[1]):
            line = f'{key}={quote}{separator.join(entries)}{quote}'
            if len(line.encode()) > LONGEST_SETTING:
                stop('This server has reached the number of clients that fit in the client app settings. Use another server')
            text = put(text, key, line)
    return text, added


def replace_file(path, text):
    info = os.stat(path)
    temporary = path + '.new'
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as file:
        file.write(text)
        file.flush()
        os.fsync(file.fileno())
    os.chown(temporary, info.st_uid, info.st_gid)
    os.chmod(temporary, info.st_mode & 0o777)
    os.replace(temporary, path)


def save_settings(path, text):
    backup = path + '.before-onboarding'
    shutil.copy2(path, backup)
    os.chmod(backup, 0o600)
    replace_file(path, text)


def health(host):
    """The client app's answer for this client, or None when it gives no answer at all."""
    try:
        request = urllib.request.Request(f"http://127.0.0.1:{s['port']}/api/health", headers={'Host': host})
        return urllib.request.urlopen(request, timeout=5).status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError:
        return None


def not_working(clients, seconds):
    until = time.time() + seconds
    while health(clients[0]['host']) is None:
        if time.time() > until:
            return clients
        time.sleep(1)
    for attempt in range(5):
        clients = [client for client in clients if health(client['host']) != 200]
        if not clients:
            break
        time.sleep(2)
    return clients


def clients():
    path = s['envFile']
    old = read(path)
    new, added = add_to_settings(old, s['clients'])
    if not added or (new == old and not not_working(added, 3)):
        return
    if new != old:
        save_settings(path, new)
    restart = run(*s['restart'])
    # The app checks all its clients, old and new, one by one before it answers.
    total = re.search(r'^DEFAULT_TENANT_DOMAINS=.*$', new, re.M).group().count(',') + 1
    broken = added if restart.returncode else not_working(added, 120 + total)
    if len(broken) < len(added):
        for client in broken:
            failed(client, 'The client app does not answer for this client')
        return
    if new != old:
        replace_file(path, old)
        run(*s['restart'])
        stop('The client app did not accept the new clients. Its old settings were put back and it was restarted')
    stop('The client app did not answer for these clients after a restart')


def plain_setting(text, key, default=''):
    found = re.search(rf'^{key}=(.*)$', text, re.M)
    value = found.group(1).strip() if found else ''
    if len(value) > 1 and value[0] in '"\'' and value[-1] == value[0]:
        return value[1:-1]
    return value or default


def database(text, query):
    """Runs a query with the client app's own database login."""
    name = plain_setting(text, 'DB_NAME')
    command = ['mysql', '--batch', '--skip-column-names', '--connect-timeout=10', '-h', plain_setting(text, 'DB_HOST', '127.0.0.1'),
               '-P', plain_setting(text, 'DB_PORT', '3306'), '-u', plain_setting(text, 'DB_USER'), name, '-e', query]
    try:
        # Not on the command line, where every user of the server could read it.
        result = subprocess.run(command, capture_output=True, text=True, timeout=60, env={**os.environ, 'MYSQL_PWD': plain_setting(text, 'DB_PASSWORD')})
    except (OSError, subprocess.TimeoutExpired):
        result = None
    if not result or result.returncode:
        stop('The database of the client app could not be used on this server')
    return [line.split('\t') for line in result.stdout.splitlines()]


def own_names(client):
    return {client['host'], f"www.{client['host']}"}


def nothing_here():
    """A new server without Nginx and client app: its websites only exist in DNS."""
    return not shutil.which('nginx') and not os.path.exists(s['envFile'])


def look():
    """Only reads. Tells what is needed to bring an older client back: its admin, and whether it has data."""
    empty = nothing_here()
    if not empty and not os.path.exists(s['envFile']):
        stop('The settings of the client app were not found on this server')
    text = '' if empty else with_lists(read(s['envFile']))
    admins = [part.split('=', 1) for part in setting(text, 'TENANT_SUPER_ADMINS', ';')[1]] if text else []
    owners = {part[0].strip().lower(): part[1] for part in admins if len(part) == 2}
    for client in s['clients']:
        host = client['host']
        # The client app finds a client by its address without dots, also when it has no web address any more.
        has_data = bool(text) and bool(database(text, 'SELECT t.id FROM tenants t LEFT JOIN tenant_domains d ON d.tenant_id = t.id '
                                                      f"WHERE d.domain IN ('{host}', 'www.{host}') OR t.slug = '{host.replace('.', '')}' LIMIT 1"))
        name, _, mobile = owners.get(host, '').rpartition(',')
        found = json.dumps({'admin': name.strip(), 'mobile': mobile.strip(), 'hasData': has_data})
        print(f'KNOWN {host}: {base64.b64encode(found.encode()).decode()}')


def certificates():
    """The names in each SSL certificate that Certbot keeps here."""
    found = {}
    for path in glob.glob(f'{CERTIFICATES}/*/fullchain.pem'):
        text = run('openssl', 'x509', '-in', path, '-noout', '-ext', 'subjectAltName').stdout
        found[path.split('/')[-2]] = re.findall(r'DNS:([^,\s]+)', text)
    return found


def is_elsewhere(name):
    """True only when DNS clearly says that this name does not lead here any more."""
    for attempt in range(3):
        try:
            return s['ip'] not in socket.gethostbyname_ex(name)[2]
        except socket.gaierror as error:
            if error.errno in (socket.EAI_NONAME, getattr(socket, 'EAI_NODATA', socket.EAI_NONAME)):
                return True
            time.sleep(2)
    return False


def leave_shared_certificates(going):
    """
    A certificate can only be renewed while all its names lead here. So before clients leave, certificates
    they share with others are issued again without them. Returns the clients that can go on.
    """
    for name, names in certificates().items():
        leaving = set().union(*(own_names(client) for client in going))
        others = [other for other in names if other not in leaving]
        if len(others) == len(names) or not others:
            continue
        # Names that are gone already would stop the renewal too.
        left = [other for other in others if not is_elsewhere(other)]
        if not left:
            continue
        renewal = f'{os.path.dirname(CERTIFICATES)}/renewal/{name}.conf'
        settings = read(renewal) if os.path.exists(renewal) else ''
        method = re.search(r'^authenticator\s*=\s*(\S+)', settings, re.M)
        folder = re.search(r'^webroot_path\s*=\s*([^,\n]+)', settings, re.M)
        command = ['certbot', 'certonly', '--non-interactive', '--agree-tos', '--cert-name', name, '--renew-with-new-domains',
                   '--authenticator', method.group(1) if method else 'nginx', '--deploy-hook', 'systemctl reload nginx']
        if folder and method and method.group(1) == 'webroot':
            command += ['--webroot-path', folder.group(1).strip()]
        for other in left:
            command += ['-d', other]
        result = run(*command, timeout=900)
        if result.returncode or set(certificates().get(name, [])) != set(left):
            details = [line.strip() for line in result.stdout.splitlines() if 'Detail:' in line or 'too many' in line.lower()]
            for client in going:
                if own_names(client) & set(names):
                    failed(client, 'It shares an SSL certificate with other clients, and a new one without it was not issued, so its website was not changed. '
                                   + (details[0][:200] if details else 'See /var/log/letsencrypt/letsencrypt.log on the server'))
            going = [client for client in going if not own_names(client) & set(names)]
    return going


def directives(text):
    """Nginx settings as a list of (words, start, end, inner list or None). A word is (text, start, end)."""
    pattern = r'''#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\$\{\w+\}|\\.|[^\s{};"'\\])+|\s+'''
    tokens = re.finditer(pattern, text, re.S)

    def level(inside):
        found, words = [], []
        for token in tokens:
            value = token.group()
            if value[0] == '#' or value.isspace():
                continue
            if value == '}':
                if not inside or words:
                    raise ValueError
                return found, token.end()
            if value in ';{':
                inner, end = level(True) if value == '{' else (None, token.end())
                found.append((words, words[0][1] if words else token.start(), end, inner))
                words = []
            else:
                words.append((value, token.start(), token.end()))
        if inside or words:
            raise ValueError
        return found, len(text)
    return level(False)[0]


def without_names(text, leaving):
    """The same Nginx file without these names. A website that has no other names is removed completely."""
    cuts = []

    def cut(start, end):
        # With the spaces before it, and with the end of its line when nothing else is on that line.
        while start and text[start - 1] in ' \t':
            start -= 1
        if not start or text[start - 1] == '\n':
            end = re.compile(r'([ \t]*# managed by Certbot)?[ \t]*\n?').match(text, end).end()
        cuts.append((start, end))

    def visit(items):
        for words, start, end, inner in items:
            if inner is None:
                continue
            if not words or words[0][0] != 'server':
                visit(inner)
                continue
            lists = [item for item in inner if item[0] and item[0][0][0] == 'server_name']
            names = [word for item in lists for word in item[0][1:]]
            gone = [word for word in names if word[0].strip('"\'').lower() in leaving]
            if not gone:
                continue
            if len(gone) == len(names):
                cut(start, end)
                continue
            for item in lists:
                if all(word in gone for word in item[0][1:]):
                    cut(item[1], item[2])
                else:
                    for word in item[0][1:]:
                        if word in gone:
                            cut(word[1], word[2])
            for item in inner:
                # Certbot adds: if ($host = <name>) { return 301 ...; }
                condition = re.fullmatch(r'if \(\s*\$host = "?([^")\s]+)"?\s*\)', ' '.join(word[0] for word in item[0]))
                if condition and condition.group(1).lower() in leaving:
                    cut(item[1], item[2])
    visit(directives(text))

    result, position = [], 0
    for start, end in sorted(cuts):
        result.append(text[position:max(start, position)])
        position = max(position, end)
    return ''.join(result) + text[position:]


def leave_shared_files(going):
    """Takes the names of these clients out of Nginx files that were not made by this app. Returns the clients that can go on."""
    leaving = set().union(*(own_names(client) for client in going))
    paths = {os.path.realpath(path) for path in re.findall(r'^# configuration file (.+):$', run('nginx', '-T').stdout, re.M)}
    old = {path: read(path) for path in paths if path.startswith(SITES + '/')}
    try:
        new = {path: without_names(text, leaving) for path, text in old.items() if any(name in text for name in leaving)}
    except ValueError:
        stop('The Nginx files on this server could not be understood, so they were not changed')
    changed = [path for path in new if new[path] != old[path]]
    if not changed:
        return going
    backup = f"/var/backups/cc-onboard/{time.strftime('%Y%m%d-%H%M%S')}"
    for path in changed:
        os.makedirs(os.path.dirname(backup + path), mode=0o700, exist_ok=True)
        shutil.copy2(path, backup + path)
    for path in changed:
        replace_file(path, new[path])
    if not nginx_accepts():
        for path in changed:
            replace_file(path, old[path])
        for client in going:
            failed(client, 'Nginx did not accept its settings without this website, so they were put back')
        return []
    reload_nginx()
    return going


def offline():
    """Switches clients off. Their data stays in the database and in the uploaded files."""
    if nothing_here():
        return
    path = s['envFile']
    if not os.path.exists(path):
        stop('The settings of the client app were not found on this server')
    text = with_lists(read(path))
    if not nginx_accepts():
        stop('Nginx already has a problem on this server, so nothing was changed')

    # First everything that could be a reason not to touch a client.
    main = plain_setting(text, 'DEFAULT_TENANT_DOMAIN').lower()
    domains = [part for part in [main, *(part.lower() for part in setting(text, 'DEFAULT_TENANT_DOMAINS', ',')[1])] if part]
    going, tenants = [], []
    for client in s['clients']:
        host = client['host']
        own = own_names(client)
        rows = database(text, 'SELECT o.tenant_id, o.domain FROM tenant_domains d JOIN tenant_domains o ON o.tenant_id = d.tenant_id '
                              f"WHERE d.domain IN ('{host}', 'www.{host}')")
        if host == main or (plain_setting(text, 'DEFAULT_TENANT_ID') and domains[:1] == [host]):
            # The next start of the client app would bring it back, or give its identity to the next one in the list.
            failed(client, 'This is the default client of the client app, so it cannot be taken offline here')
        elif {domain.lower() for _, domain in rows} - own:
            failed(client, 'This client also uses another web address. Remove that one in the client app first')
        elif not all(re.fullmatch(r'[0-9a-fA-F-]{36}', tenant) for tenant, _ in rows):
            failed(client, 'The client app has an unexpected identity for this client')
        else:
            going.append(client)
            tenants.append((client, {tenant for tenant, _ in rows}))
    # Before anything else, because this is the only part that needs Let's Encrypt to agree.
    going = leave_shared_certificates(going) if going else []
    if not going:
        return
    hosts = {client['host'] for client in going}
    tenants = [tenant for client, ids in tenants if client in going for tenant in ids]

    # From the settings first, so that a restart at any moment does not bring these clients back.
    new = text
    for key, separator in (('DEFAULT_TENANT_DOMAINS', ','), ('TENANT_SUPER_ADMINS', ';')):
        quote, entries = setting(new, key, separator)
        left = [part for part in entries if part.split('=', 1)[0].strip().lower() not in hosts]
        if len(left) != len(entries):
            new = put(new, key, f'{key}={quote}{separator.join(left)}{quote}')
    if new != text:
        save_settings(path, new)

    # The client app looks these up at every request, so no restart is needed.
    if tenants:
        ids = ', '.join(f"'{tenant}'" for tenant in tenants)
        database(text, f"START TRANSACTION; UPDATE tenants SET status = 'suspended' WHERE id IN ({ids}); "
                       f'DELETE FROM tenant_domains WHERE tenant_id IN ({ids}); COMMIT;')

    def ours(client):
        return os.path.exists(available(client['host'])) and MARK in read(available(client['host']))

    linked = [client for client in going if ours(client) and os.path.lexists(enabled(client['host']))]
    off = apply_sites(linked, lambda c: os.unlink(enabled(c['host'])), lambda c: os.symlink(available(c['host']), enabled(c['host'])),
                      'Nginx did not accept its settings without this website') if linked else []
    unlinked = [client for client in going if client not in linked]
    for client in off + unlinked:
        if ours(client):
            os.unlink(available(client['host']))

    # Only now: Nginx does not start when a certificate it uses is missing.
    done = off + (leave_shared_files(unlinked) if unlinked else [])
    leaving = set().union(*(own_names(client) for client in done))
    in_use = run('nginx', '-T').stdout
    for name, names in certificates().items():
        if not names or not set(names) <= leaving:
            continue
        client = next(client for client in done if own_names(client) & set(names))
        # Kept while Nginx still uses it for another name, because Nginx would not start without it.
        if f'{CERTIFICATES}/{name}/' not in in_use and run('certbot', 'delete', '--non-interactive', '--cert-name', name, timeout=120).returncode:
            failed(client, 'Its SSL certificate could not be deleted')


{'web': web, 'check': check, 'nginx': nginx, 'ssl': ssl, 'https': https, 'clients': clients, 'look': look, 'offline': offline}[step]()
print('DONE')
