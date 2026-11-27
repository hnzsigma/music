const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const chalk = require('chalk');
const ID3 = require('node-id3').Promise;
const readline = require('readline');
const { execFile, execFileSync, spawn } = require('child_process');
const https = require('https');
const http = require('http');
const url = require('url');
const processedIds = new Set();

const MUSIC_PATH = '/storage/emulated/0/Music';
const YTDLP = 'yt-dlp';
const MAX_SIZE_BYTES = 100 * 1024 * 1024;
const FFMPEG_PATHS = [
    '/data/data/com.termux/files/usr/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
];

const findFfmpeg = () => {
    for (const p of FFMPEG_PATHS) {
        if (fsSync.existsSync(p)) return p;
    }
    try {
        const which = execFileSync('which', ['ffmpeg'], { encoding: 'utf-8' }).trim();
        if (which) return which;
    } catch {}
    return null;
};

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

const ask = (q) =>
    new Promise((res) => rl.question(q, res));

const green = (t) => chalk.greenBright(t);
const white = (t) => chalk.white(t);
const cyan = (t) => chalk.cyan(t);
const red = (t) => chalk.red(t);
const yellow = (t) => chalk.yellow(t);

const sanitize = (name) =>
    name.replace(/[<>:"/\\|?*]+/g, '').trim();

const sleep = (ms) =>
    new Promise(r => setTimeout(r, ms));

const fetchBuffer = (rawUrl) =>
    new Promise((resolve, reject) => {
        const parsed = new url.URL(rawUrl);
        const lib = parsed.protocol === 'https:' ? https : http;
        const req = lib.request(
            {
                hostname: parsed.hostname,
                path: parsed.pathname + parsed.search,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            },
            (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
                    return fetchBuffer(res.headers.location).then(resolve).catch(reject);

                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve(Buffer.concat(chunks)));
            }
        );
        req.on('error', reject);
        req.end();
    });

const ytSearchMany = (query, count) =>
    new Promise((resolve, reject) => {
        const args = [
            `ytsearch${count}:${query}`,
            '--dump-json',
            '--no-playlist',
            '--quiet',
            '--js-runtimes', 'node',
        ];

        execFile(YTDLP, args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout) => {
            if (err) return reject(new Error('yt-dlp search gagal: ' + err.message));

            try {
                const results = stdout
                    .trim()
                    .split('\n')
                    .filter(Boolean)
                    .map(l => JSON.parse(l));

                resolve(results);
            } catch {
                reject(new Error('Gagal parse hasil pencarian'));
            }
        });
    });

const ytInfo = (videoUrl) =>
    new Promise((resolve, reject) => {
        const args = [
            videoUrl,
            '--dump-json',
            '--no-playlist',
            '--quiet',
            '--js-runtimes', 'node',
        ];

        execFile(YTDLP, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
            if (err) return reject(new Error('yt-dlp info gagal: ' + err.message));

            try {
                resolve(JSON.parse(stdout.trim()));
            } catch {
                reject(new Error('Gagal parse info video'));
            }
        });
    });

const ytPlaylistEntries = (playlistUrl) =>
    new Promise((resolve, reject) => {
        const args = [
            playlistUrl,
            '--flat-playlist',
            '--dump-json',
            '--quiet',
            '--js-runtimes', 'node',
        ];

        execFile(YTDLP, args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout) => {
            if (err) return reject(new Error('yt-dlp playlist gagal: ' + err.message));

            try {
                const results = stdout
                    .trim()
                    .split('\n')
                    .filter(Boolean)
                    .map(l => JSON.parse(l));

                resolve(results);
            } catch {
                reject(new Error('Gagal parse playlist'));
            }
        });
    });

const ytDownload = (videoUrl, outputTemplate, ffmpegPath) =>
    new Promise((resolve, reject) => {
        const args = [
            videoUrl,
            '--no-playlist',
            '--output', outputTemplate,
            '--progress',
            '--js-runtimes', 'node',
        ];

        if (ffmpegPath) {
            args.push(
                '--extract-audio',
                '--audio-format', 'mp3',
                '--audio-quality', '0',
                '--ffmpeg-location', ffmpegPath
            );
        } else {
            args.push(
                '-f',
                'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio'
            );
        }

        const proc = spawn(YTDLP, args, {
            stdio: ['ignore', 'inherit', 'inherit']
        });

        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`yt-dlp keluar dengan kode ${code}`));
        });

        proc.on('error', reject);
    });

const findDownloadedFile = async (dir, baseName) => {
    const entries = await fs.readdir(dir);
    return entries.find(e => e.startsWith(baseName)) || null;
};

const getFileSizeBytes = (filePath) => {
    try {
        return fsSync.statSync(filePath).size;
    } catch {
        return 0;
    }
};

const estimateSizeBytes = (info) => {
    if (info.filesize) return info.filesize;
    if (info.filesize_approx) return info.filesize_approx;
    if (info.duration && info.abr)
        return Math.round((info.abr * 1000 / 8) * info.duration);

    return null;
};

const processSong = async (info, customTitle, checkSize = true) => {
    try {
        const title = customTitle || info.title;
        const safeName = sanitize(title);
        const ffmpeg = findFfmpeg();

        if (!ffmpeg) {
            console.log(
                yellow('ffmpeg tidak ditemukan. Install dengan: pkg install ffmpeg')
            );
            console.log(
                yellow('Download akan menggunakan format audio asli (m4a/webm).')
            );
        }

        if (checkSize) {
            const estimated = estimateSizeBytes(info);

            if (estimated !== null) {
                const mb = (estimated / 1024 / 1024).toFixed(1);

                if (estimated > MAX_SIZE_BYTES) {
                    console.log(
                        yellow(`Estimasi ukuran ${mb} MB — melebihi batas 50 MB, skip.`)
                    );
                    return 'oversize';
                }

                console.log(white(`Estimasi ukuran: ${mb} MB`));
            }
        }

        const outputTemplate =
            path.join(MUSIC_PATH, `${safeName}.%(ext)s`);

        const outputMp3 =
            path.join(MUSIC_PATH, `${safeName}.mp3`);

        await fs.mkdir(MUSIC_PATH, { recursive: true });

        console.log(cyan(`Judul   : ${info.title}`));
        console.log(
            cyan(`Channel : ${info.uploader || info.channel || '-'}`)
        );
        console.log(white('Downloading...'));

        const targetUrl = info.webpage_url || `https://www.youtube.com/watch?v=${info.id}`;

        await ytDownload(
            targetUrl,
            outputTemplate,
            ffmpeg
        );

        const finalPath = ffmpeg
            ? outputMp3
            : path.join(
                MUSIC_PATH,
                await findDownloadedFile(MUSIC_PATH, safeName) ||
                `${safeName}.m4a`
            );

        if (checkSize && fsSync.existsSync(finalPath)) {
            const actualSize = getFileSizeBytes(finalPath);
            const actualMb =
                (actualSize / 1024 / 1024).toFixed(1);

            if (actualSize > MAX_SIZE_BYTES) {
                console.log(
                    yellow(
                        `Ukuran aktual ${actualMb} MB — melebihi 50 MB, file dihapus.`
                    )
                );

                await fs.unlink(finalPath);
                return 'oversize';
            }
        }

        if (info.thumbnail && fsSync.existsSync(finalPath)) {
            try {
                console.log(white('Mengambil thumbnail...'));

                const thumb =
                    await fetchBuffer(info.thumbnail);

                await ID3.write(
                    {
                        title: title,
                        artist: info.uploader || info.channel || '',
                        album: info.album || '',
                        APIC: thumb,
                    },
                    finalPath
                );
            } catch {
                console.log(
                    yellow('Thumbnail gagal, file tetap tersimpan.')
                );
            }
        }

        console.log(green(`Tersimpan: ${finalPath}`));
        return 'ok';

    } catch (e) {
        console.log(red(`Error: ${e.message}`));
        return 'error';
    }
};

const downloadByTitle = async (title) => {
    console.log(white('Mencari lagu...'));

    const candidates =
        await ytSearchMany(title, 5);

    const fresh =
        candidates.filter(i => !processedIds.has(i.id));

    for (const info of fresh) {
        processedIds.add(info.id);

        const result =
            await processSong(info, title, true);

        if (result === 'ok')
            return true;

        if (result === 'oversize') {
            console.log(
                yellow('Mencoba kandidat berikutnya...')
            );
            continue;
        }

        return false;
    }

    console.log(
        red(
            `Semua kandidat untuk "${title}" melebihi 50 MB atau gagal.`
        )
    );

    return false;
};

const downloadByLink = async (link, customTitle) => {
    console.log(white('Mengambil info video...'));

    const info = await ytInfo(link);

    const result =
        await processSong(
            info,
            customTitle || null,
            false
        );

    return result !== 'error';
};

const playlistMode = async () => {
    const link = await ask(white('[?] Link Playlist YouTube : '));

    if (!link.trim()) return;

    console.log(white('Mengambil daftar lagu dari playlist...'));

    try {
        const entries = await ytPlaylistEntries(link.trim());
        console.log(cyan(`Ditemukan ${entries.length} lagu di dalam playlist.`));

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            console.log(cyan(`\n>> [${i + 1}/${entries.length}] ${entry.title}`));

            const targetUrl = entry.webpage_url || `https://www.youtube.com/watch?v=${entry.id}`;
            
            try {
                const info = await ytInfo(targetUrl);
                await processSong(info, null, true);
            } catch (err) {
                console.log(red(`Gagal memproses lagu: ${err.message}`));
            }

            await sleep(3000);
        }

        console.log(green('\nSelesai mendownload playlist!'));
    } catch (e) {
        console.log(red(`Gagal membaca playlist: ${e.message}`));
    }
};

const menu = () => {
    console.log('');
    console.log(
        white('[') + green('01') + white('] Download Input Judul')
    );
    console.log(
        white('[') + green('02') + white('] Download Auto TXT')
    );
    console.log(
        white('[') + green('03') + white('] Download via Link YouTube')
    );
    console.log(
        white('[') + green('04') + white('] Download Playlist YouTube')
    );
    console.log(
        white('[') + green('00') + white('] Exit')
    );
    console.log('');
};

const manualMode = async () => {
    while (true) {
        const q =
            await ask(white('[?] Judul : '));

        if (!q.trim()) break;

        await downloadByTitle(q.trim());

        const again =
            await ask(white('[#] Lagi? [y/n] : '));

        if (again.toLowerCase() !== 'y')
            break;
    }
};

const txtMode = async () => {
    const file =
        await ask(white('[?] File TXT : '));

    if (!file.trim()) return;

    try {
        const content =
            await fs.readFile(
                file.trim(),
                'utf-8'
            );

        const lines =
            content
                .split('\n')
                .map(l => l.trim())
                .filter(Boolean);

        for (const title of lines) {
            console.log(cyan(`\n>> ${title}`));

            await downloadByTitle(title);

            await sleep(3000);
        }

    } catch {
        console.log(red('File tidak ditemukan.'));
    }
};

const linkMode = async () => {
    while (true) {
        const link =
            await ask(white('[?] Link YouTube : '));

        if (!link.trim()) break;

        const customTitle =
            await ask(white('[?] Nama file : '));

        await downloadByLink(
            link.trim(),
            customTitle.trim() || null
        );

        const again =
            await ask(white('[#] Lagi? [y/n] : '));

        if (again.toLowerCase() !== 'y')
            break;
    }
};

const run = async () => {
    while (true) {
        menu();

        const pick =
            await ask(white('[#] Pilih : '));

        const raw = pick.trim();

        if (raw === '0' || raw === '00')
            break;

        else if (raw === '1' || raw === '01')
            await manualMode();

        else if (raw === '2' || raw === '02')
            await txtMode();

        else if (raw === '3' || raw === '03')
            await linkMode();

        else if (raw === '4' || raw === '04')
            await playlistMode();

        else
            console.log(red('Pilihan tidak valid.'));
    }

    rl.close();
};

run();