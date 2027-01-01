# Runs on a client server as root, sent over SSH by server/deployments.js.
# deployments.js puts one line in front of this file: SETTINGS = '<settings in base64>'
#   versions  reads the branches and commits from GitHub (in a temporary folder that is removed again)
#   status    reads which version runs here
#   run       updates the client app. It runs by itself, so a lost connection does not interrupt it.
# "[[<id>:stage:<name>:<time>]]" and "[[<id>:result:<base64>]]" in the output tell deployments.js how far it is.
import base64, fcntl, glob, gzip, http.client, json, os, re, shutil, signal, socket, ssl, subprocess, sys, tempfile, threading, time, traceback
import urllib.error, urllib.request, zlib

step = sys.argv[1]
s = json.loads(base64.b64decode(SETTINGS))
BASE = s.get('base', '/var/lib/cc-deploy')
BACKUPS = s.get('backups', '/var/backups/cc-deploy')
KEEP_BACKUPS = 10
# Asked instead of a client when the server has none. The client app may refuse it, but it answers.
NO_CLIENT = 'localhost'
# A build of the client app needs about this much.
MIN_MEMORY_MB = 1200
MIN_DISK_MB = 4000
os.umask(0o022)
ENV = {**os.environ, 'HOME': os.environ.get('HOME', '/root'), 'NO_COLOR': '1', 'CI': '1', 'GIT_TERMINAL_PROMPT': '0',
       # Never asks a question, and refuses an unknown GitHub.
       'GIT_SSH_COMMAND': 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes'}
ENV.pop('NODE_ENV', None)  # "production" would leave out what the build needs.
if s.get('nodePath'):
    ENV['PATH'] = f"{s['nodePath']}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


class Problem(Exception):
    pass


class Stopped(Exception):
    pass


def clean(text):
    """Without colours, and without a password that is part of an address."""
    text = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', text)
    return re.sub(r'://[^/\s:@]+:[^/\s@]+@', '://***@', text)


def say(text):
    print(clean(text), flush=True)


def quiet(*command, cwd=None, timeout=60):
    return subprocess.run(command, cwd=cwd, env=ENV, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=timeout)


def git(folder, *arguments):
    # The folder can belong to another user, which Git refuses by default.
    return quiet('git', '-c', f'safe.directory={folder}', '-C', folder, *arguments)


def give(data):
    print('DATA ' + base64.b64encode(zlib.compress(json.dumps(data).encode())).decode())


def scripts_in(folder):
    return sorted(name for name in os.listdir(f"{folder}/{s['scripts']}") if name.endswith('.sql')) if os.path.isdir(f"{folder}/{s['scripts']}") else []


# ---------------------------------------------------------------- only reading

def versions():
    folder = tempfile.mkdtemp(prefix='cc-deploy-')
    try:
        # History and file names only, so this takes a few seconds.
        copy = subprocess.run(['git', 'clone', '--bare', '--quiet', '--filter=blob:none', s['url'], folder + '/repo'], env=ENV,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=120)
        if copy.returncode:
            say(copy.stdout)
            print('PROBLEM: GitHub did not give access to this repository')
            return
        repo, branches, commits = folder + '/repo', [], {}
        for line in git(repo, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').stdout.split():
            ids = []
            for row in git(repo, 'log', '-30', '--format=%H%x1f%cI%x1f%an%x1f%s', line).stdout.splitlines():
                commit, date, author, subject = row.split('\x1f', 3)
                ids.append(commit)
                if commit not in commits:
                    names = git(repo, 'ls-tree', '--name-only', commit, s['scripts'] + '/').stdout.split('\n')
                    commits[commit] = {'date': date, 'author': author, 'subject': subject[:200],
                                       'scripts': [os.path.basename(name) for name in names if name.endswith('.sql')]}
            branches.append({'name': line, 'commits': ids})
        give({'branches': branches, 'commits': commits})
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def current(folder):
    """The version in this folder, or None when it did not come from GitHub."""
    if not os.path.isdir(folder + '/.git'):
        return None
    row = git(folder, 'log', '-1', '--format=%H%x1f%cI%x1f%s').stdout.strip().split('\x1f', 2)
    if len(row) != 3:
        return None
    return {'commit': row[0], 'date': row[1], 'subject': row[2][:200], 'branch': git(folder, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.strip()}


def status():
    folder = s['folder']
    found = {'installed': os.path.isdir(folder), 'version': None, 'scripts': [], 'running': False}
    if found['installed']:
        names = clients()
        found.update(version=current(folder), scripts=scripts_in(folder), clients=len([name for name in names if name != NO_CLIENT]),
                     running=any(works(name) for name in names[:3]))
    give(found)


# ---------------------------------------------------------------- the client app

def setting(text, key, default=''):
    found = re.search(rf'^{key}=(.*)$', text, re.M)
    value = found.group(1).strip() if found else ''
    if len(value) > 1 and value[0] in '"\'' and value[-1] == value[0]:
        return value[1:-1]
    return value or default


def settings_text():
    if not os.path.exists(s['envFile']):
        raise Problem('The settings of the client app were not found on this server')
    with open(s['envFile']) as file:
        return file.read()


def clients():
    text = settings_text()
    names = [setting(text, 'DEFAULT_TENANT_DOMAIN'), *setting(text, 'DEFAULT_TENANT_DOMAINS').split(',')]
    return list(dict.fromkeys(name.strip().lower() for name in names if name.strip())) or [NO_CLIENT]


def health(host):
    try:
        request = urllib.request.Request(f"http://127.0.0.1:{s['port']}/api/health", headers={'Host': host})
        return urllib.request.urlopen(request, timeout=5).status
    except urllib.error.HTTPError as error:
        return error.code
    except (OSError, http.client.HTTPException):
        return None


def works(name):
    status = health(name)
    return status == 200 or (name == NO_CLIENT and status is not None)


def page(host):
    """The front page of a website, as Nginx on this server gives it."""
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection(('127.0.0.1', 443), timeout=5) as plain, context.wrap_socket(plain, server_hostname=host) as secure:
            connection = http.client.HTTPSConnection(host, timeout=5)
            connection.sock = secure
            connection.request('GET', '/')
            answer = connection.getresponse()
            return answer.read() if answer.status == 200 else None
    except (OSError, ValueError, http.client.HTTPException):
        return None


def front_page(folder):
    with open(folder + '/frontend/dist/index.html', 'rb') as file:
        return file.read()


# ---------------------------------------------------------------- the update

def mark(kind, value):
    print(f"[[{s.get('id')}:{kind}:{value}]]", flush=True)


def stage(name):
    if stop_wanted():
        raise Stopped()
    mark('stage', f'{name}:{int(time.time())}')
    say(f'\n===== {name} =====')


def stop_wanted():
    return os.path.exists(f"{BASE}/runs/{s['id']}/stop")


def command(*words, cwd=None, minutes=30, stoppable=True, polite=True, shown=None):
    """Runs a program and shows what it prints. The live client app goes first when the server is busy."""
    say('$ ' + (shown or ' '.join(words)))

    def before_start():
        if polite:
            os.nice(10)
            # If memory runs out, Linux ends the build and not the database.
            with open('/proc/self/oom_score_adj', 'w') as file:
                file.write('900')

    process = subprocess.Popen(words, cwd=cwd, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors='replace',
                               start_new_session=True, preexec_fn=before_start)
    ended, reason = threading.Event(), []

    def watch():
        until = time.time() + minutes * 60
        while not ended.wait(1):
            if stoppable and stop_wanted():
                reason.append('stopped')
            elif time.time() > until:
                reason.append('late')
            if reason:
                os.killpg(process.pid, signal.SIGKILL)
                return
    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    for line in process.stdout:
        say(line.rstrip('\n'))
    code = process.wait()
    ended.set()
    watcher.join()
    if 'stopped' in reason:
        raise Stopped()
    if 'late' in reason:
        raise Problem(f'"{shown or " ".join(words)}" took longer than {minutes} minutes and was stopped')
    return code


def must(*words, problem, **options):
    code = command(*words, **options)
    if code:
        raise Problem(f'{problem} (exit code {code}). See the console output')


def megabytes(key):
    with open('/proc/meminfo') as file:
        return int(re.search(rf'^{key}:\s+(\d+)', file.read(), re.M).group(1)) // 1024


def take_lock(path, wait_minutes, problem):
    lock = open(path, 'w')
    until = time.time() + wait_minutes * 60
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return lock
        except BlockingIOError:
            if time.time() >= until:
                raise Problem(problem) from None
            time.sleep(2)


APP, NEW, OLD = s.get('folder'), f'{BASE}/new', f'{BASE}/previous'


def move_uploads(source, target):
    """Uploaded files are moved, not copied, so there is only ever one place with all of them."""
    if os.path.isdir(source + '/backend/uploads') and not os.path.exists(target + '/backend/uploads'):
        os.rename(source + '/backend/uploads', target + '/backend/uploads')


def repair():
    """If this server lost power in the middle of an earlier switch, finishes putting the old version back."""
    if not os.path.isdir(APP) and os.path.isdir(OLD):
        say('An earlier update was interrupted. Putting the previous version back first.')
        os.rename(OLD, APP)
    elif os.path.isdir(OLD):
        move_uploads(OLD, APP)


def check():
    repair()
    if not os.path.isdir(APP):
        raise Problem('The client app is not installed on this server')
    if os.stat(BASE).st_dev != os.stat(APP).st_dev:
        raise Problem(f'{BASE} and the client app are on different disks')
    version = current(APP)
    say(f"Current version: {version['commit'][:7]} from {version['date']}, {version['subject']}" if version else 'Current version: unknown, it did not come from GitHub')
    if version:
        # These are not in GitHub, and every update keeps them.
        kept = tuple(f'?? {name}/' for name in ['backend/uploads', *s.get('keep', [])])
        changed = [line for line in git(APP, 'status', '--porcelain', '--untracked-files=all').stdout.splitlines() if not line.startswith(kept)]
        if changed:
            say('\n'.join(changed[:50]))
            raise Problem(f'{len(changed)} files were changed by hand on this server and would be lost. Put them in GitHub or remove them first')
    memory, disk = megabytes('MemAvailable'), shutil.disk_usage(BASE).free // 2 ** 20
    say(f'Free memory: {memory} MB. Free disk space: {disk} MB')
    if memory < MIN_MEMORY_MB:
        raise Problem(f'Only {memory} MB of memory is free, and a build needs {MIN_MEMORY_MB} MB')
    if disk < MIN_DISK_MB:
        raise Problem(f'Only {disk} MB of disk space is free, and an update needs {MIN_DISK_MB} MB')
    names = clients()
    working = [name for name in names if works(name)]
    say('This server has no clients yet' if names == [NO_CLIENT] else f'{len(working)} of {len(names)} clients answer now')
    if not working:
        raise Problem('The client app does not answer now, so an update could not be checked. Repair it first')
    must('node', '--version', problem='Node was not found on this server')
    return version


def untracked_settings(source, target, part):
    """Settings files are never in GitHub, so the new version gets those of the old one."""
    for path in sorted(glob.glob(f'{source}/{part}/.env*')):
        copy = path.replace(source, target, 1)
        if os.path.isfile(path) and not os.path.exists(copy):
            info = os.stat(path)
            shutil.copy2(path, copy)
            os.chown(copy, info.st_uid, info.st_gid)
            say(f'Kept {part}/{os.path.basename(path)}')


def download(version):
    shutil.rmtree(NEW, ignore_errors=True)
    must('git', 'clone', '--no-checkout', '--branch', s['branch'], s['url'], NEW, problem='GitHub did not give the code', minutes=10)
    if git(NEW, 'merge-base', '--is-ancestor', s['commit'], 'HEAD').returncode:
        raise Problem(f"Version {s['commit'][:7]} is not on the branch {s['branch']}")
    if version and git(NEW, 'cat-file', '-e', version['commit'] + '^{commit}').returncode:
        raise Problem(f"The version on this server ({version['commit'][:7]}) is not in GitHub, so it could be lost")
    must('git', 'reset', '--hard', s['commit'], cwd=NEW, problem='The code could not be written')
    new_scripts = [name for name in scripts_in(NEW) if name not in scripts_in(APP)]
    if new_scripts:
        say('New database scripts, which the client app does not run by itself:\n  ' + '\n  '.join(new_scripts))
        if set(new_scripts) - set(s['confirmedScripts']):
            raise Problem('This version has new database scripts that were not confirmed. Nothing was changed')
        say('They were confirmed when this update was started.')
    untracked_settings(APP, NEW, 'frontend')


def build():
    for part, result in (('backend', 'dist/app.js'), ('frontend', 'dist/index.html')):
        folder = f'{NEW}/{part}'
        # Some packages download a file from elsewhere, which fails now and then.
        for attempt in (1, 2, 3):
            code = command('npm', 'ci', '--include=dev', '--no-audit', '--no-fund', '--no-progress', cwd=folder)
            if not code:
                break
            if attempt == 3:
                raise Problem(f'The packages of the {part} could not be installed (exit code {code}). See the console output')
            say(f'\nInstalling the packages failed. Trying again ({attempt + 1} of 3)…')
            time.sleep(5)
        must('npm', 'run', 'build', cwd=folder, problem=f'The {part} could not be built')
        if not os.path.exists(f'{folder}/{result}'):
            raise Problem(f'The build of the {part} did not make {result}')
    # Home pages can be put on the server by hand. Those of the repository are already in the build.
    for path in glob.glob(f'{APP}/frontend/dist/tenant-homepages/*'):
        name = os.path.basename(path)
        copy = f'{NEW}/frontend/dist/tenant-homepages/{name}'
        if os.path.isfile(path) and not os.path.exists(copy) and not os.path.exists(f'{APP}/frontend/public/tenant-homepages/{name}'):
            os.makedirs(os.path.dirname(copy), exist_ok=True)
            shutil.copy2(path, copy)
            say(f'Kept the home page {name}')


def backup():
    folder = f"{BACKUPS}/{s['id']}"
    os.makedirs(BACKUPS, mode=0o700, exist_ok=True)
    os.makedirs(folder, mode=0o700)
    text = settings_text()
    shutil.copy2(s['envFile'], folder + '/env')
    os.chmod(folder + '/env', 0o600)
    words = ['mysqldump', '--single-transaction', '--no-tablespaces', '--routines', '--triggers', '--set-gtid-purged=OFF',
             '-h', setting(text, 'DB_HOST', '127.0.0.1'), '-P', setting(text, 'DB_PORT', '3306'), '-u', setting(text, 'DB_USER'), setting(text, 'DB_NAME')]
    path = folder + '/database.sql.gz'
    last = b''
    if not shutil.which('mysqldump', path=ENV['PATH']):
        raise Problem('mysqldump is missing on this server, so the database could not be backed up. Nothing was changed')
    # The password goes in the environment: a command line can be read by every user of the server.
    dump = subprocess.Popen(words, env={**ENV, 'MYSQL_PWD': setting(text, 'DB_PASSWORD')}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600), 'wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', compresslevel=6) as file:
        for block in iter(lambda: dump.stdout.read(2 ** 20), b''):
            file.write(block)
            last = (last + block)[-200:]
    if dump.wait() or b'-- Dump completed' not in last:
        raise Problem('The database could not be backed up, so nothing was changed')
    say(f'Database saved in {path} ({os.path.getsize(path) // 1024} KB)')
    for old in sorted(glob.glob(BACKUPS + '/*/'), key=os.path.getmtime)[:-KEEP_BACKUPS]:
        # Only folders that this app made.
        if re.fullmatch(r'\d+-[0-9a-f]{8}', os.path.basename(old.rstrip('/'))):
            shutil.rmtree(old)
            say(f'Removed the old backup {old}')
    return path


def swap(incoming, outgoing):
    """The live folder goes to outgoing, and incoming becomes the live one."""
    os.rename(APP, outgoing)
    try:
        os.rename(incoming, APP)
    except OSError:
        os.rename(outgoing, APP)
        raise
    move_uploads(outgoing, APP)
    return True


def not_answering(names, seconds):
    """Waits for the client app. Returns the clients that still have no answer."""
    until = time.time() + seconds
    while names:
        names = [name for name in names if not works(name)]
        if not names or time.time() > until:
            break
        time.sleep(3)
    return names


def working_version(names, sites):
    """Why the live version does not work, or None."""
    # The client app checks all its clients one by one before it answers.
    silent = not_answering(names, s.get('startSeconds', 120) + len(names))
    if silent:
        return f"The client app did not answer for {len(silent)} of {len(names)} clients ({', '.join(silent[:3])})"
    say(f'All {len(names)} clients answer. Checking that it stays that way…')
    time.sleep(s.get('steadySeconds', 20))
    silent = not_answering(names, 10)
    if silent:
        return f"The client app started but stopped again for {len(silent)} of {len(names)} clients"
    expected = front_page(APP)
    wrong = [name for name in sites if page(name) != expected]
    if wrong:
        return f"The website {wrong[0]} does not show the new version"
    if sites:
        say(f"Opened {len(sites)} websites: {', '.join(sites)}")
    return None


def switch(saved):
    # Create and Take offline use the same lock, so they cannot change the settings meanwhile.
    lock = take_lock(s.get('lock', '/run/lock/cc-onboard.lock'), 10, 'Clients are being created or taken offline on this server')
    stage('Switch')
    names = [name for name in clients() if works(name)]
    if not names:
        raise Problem('The client app stopped answering during the build, so the version was not changed')
    before = front_page(APP)
    sites = []
    for name in names[:40]:
        if len(sites) < 5 and page(name) == before:
            sites.append(name)
    untracked_settings(APP, NEW, 'backend')
    for name in s.get('keep', []):
        if os.path.exists(f'{APP}/{name}') and not os.path.exists(f'{NEW}/{name}'):
            shutil.copytree(f'{APP}/{name}', f'{NEW}/{name}', symlinks=True)
            say(f'Kept {name}')
    shutil.rmtree(OLD, ignore_errors=True)

    swapped = False
    try:
        swapped = swap(NEW, OLD)
        say('The new version is in place. Restarting the client app…')
        code = command(*s['restart'], stoppable=False, polite=False, minutes=3)
        mark('stage', f'Verify:{int(time.time())}')
        say('\n===== Verify =====')
        problem = f'The client app could not be restarted (exit code {code})' if code else working_version(names, sites)
    except Exception as error:
        traceback.print_exc(file=sys.stdout)
        problem = str(error) or 'Unexpected error'
    if not problem:
        return lock

    if not swapped and not os.path.isdir(OLD):
        raise Problem(f'The new version could not be put in place, so nothing was changed: {problem}')
    say(f'\n{problem}.\nPutting the previous version back…')
    if os.path.isdir(OLD):
        swap(OLD, NEW)
    command(*s['restart'], stoppable=False, polite=False, minutes=3)
    silent = not_answering(names, s.get('startSeconds', 120) + len(names))
    note = f'The database was not changed back; its backup is {saved}'
    if silent:
        raise Problem(f'ATTENTION: {problem}. The previous version was put back but does not answer for {len(silent)} of {len(names)} clients. {note}')
    raise Problem(f'{problem}. The previous version was put back and works. {note}')


def run():
    lock = take_lock(s.get('deployLock', '/run/lock/cc-deploy.lock'), 0, 'Another update is still running on this server')
    try:
        stage('Check')
        version = check()
        stage('Download')
        download(version)
        stage('Build')
        build()
        stage('Backup')
        saved = backup()
        onboard_lock = switch(saved)
        return {'ok': True, 'message': f"Version {s['commit'][:7]} is live"}
    finally:
        # After a success this folder does not exist any more.
        shutil.rmtree(NEW, ignore_errors=True)


if step == 'run':
    try:
        result = run()
    except Stopped:
        result = {'ok': False, 'stopped': True, 'message': 'Stopped before anything was changed'}
    except Problem as error:
        result = {'ok': False, 'message': str(error)}
    except Exception as error:
        traceback.print_exc(file=sys.stdout)
        result = {'ok': False, 'message': f'Unexpected problem: {error}'}
    say('\n' + result['message'])
    mark('result', base64.b64encode(json.dumps({**result, 'message': clean(result['message'])}).encode()).decode())
else:
    try:
        {'versions': versions, 'status': status}[step]()
    except (Problem, subprocess.TimeoutExpired) as error:
        print(f'PROBLEM: {error}')
