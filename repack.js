const { exec, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
let title = "";
let windowTitle = "";

function parseBookInfo(title) {
    const titleRegex = /^(.*)- Writ/;
    const authorRegex = /ten by (.*) -/;
    const narratorRegex = / Narrated by (.*)$/;

    const match = title.match(new RegExp(`${titleRegex.source}${authorRegex.source}${narratorRegex.source}`));

    if (!match) {
        throw new Error(`Could not parse book information from title: '${title}'`);
    }

    const titleExtracted = match[1].trim();
    const author = match[2] || null;
    const narrator = match[3] || null;

    return { title: titleExtracted, author, narrator };
}

function getBookDisplayName(folderTitle) {
    try {
        const parsed = parseBookInfo(folderTitle);
        if (parsed.title) {
            return parsed.title;
        }
    } catch {
        // Folder name doesn't match the standard Chirp naming pattern; use it as-is
    }
    return folderTitle;
}

function setWindowTitle(newTitle) {
    if (process.env.CHRIP_NO_WINDOW_TITLE === '1') {
        return;
    }

    const cleanTitle = String(newTitle || '').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleanTitle) {
        return;
    }

    // Sets the native console title via SetConsoleTitleW on Windows (and process title on Unix)
    process.title = cleanTitle;

    // Sets the terminal window/tab title via ANSI OSC 0 (Windows Terminal, macOS, Linux)
    if (process.stdout.isTTY) {
        process.stdout.write(`\x1b]0;${cleanTitle}\x07`);
    }
}

async function spawnCommand(command, cwd) {
    if (windowTitle) {
        setWindowTitle(windowTitle);
    }
    return new Promise((resolve, reject) => {
        const childProcess = spawn(command, {
            stdio: 'inherit',
            shell: true,
            cwd: cwd || process.cwd(),
        });
        childProcess.on('error', (error) => {
            reject(error);
        });
        childProcess.on('exit', (code) => {
            if (windowTitle) {
                setWindowTitle(windowTitle);
            }
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`Command exited with code ${code}.`));
            }
        });
    });
};

async function execCommand(command, cwd) {
    return new Promise((resolve, reject) => {
        exec(command, { cwd: cwd || process.cwd(), }, (error, stdout, stderr) => {
            if (error) {
                reject(error);
                return;
            }
            resolve({ stdout, stderr });
        });
    });
};

function updateTitleWithAlbum(filepath) {
    const content = fs.readFileSync(filepath, 'utf-8');
    const lines = content.split('\n');

    let titleLineIndex = null;
    let albumLineIndex = null;

    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('title=')) {
            titleLineIndex = i;
        } else if (lines[i].startsWith('album=')) {
            albumLineIndex = i;
        }
    }

    if (titleLineIndex === null || albumLineIndex === null) {
        console.log(`File '${filepath}' does not contain both required lines ('title=' and 'album=') using folder name instead`);
        const folderMeta = parseBookInfo(title);
        lines.push(`title=${folderMeta.title}`);
        lines.push(`album=${folderMeta.title}`);
        lines.push(`author=${folderMeta.author}`);
        lines.push(`artist=${folderMeta.author}; Narrated by ${folderMeta.narrator}`);
        lines.push(`album_artist=${folderMeta.author}`);
    } else {
        const albumValue = lines[albumLineIndex].slice('album='.length);
        lines[titleLineIndex] = `title=${albumValue}`;
    }

    fs.writeFileSync(filepath, lines.join('\n'));
}

async function probeAudioFile(filepath) {
    const command = `ffprobe -v quiet -print_format json -select_streams a:0 -show_entries format=duration:format_tags=title:stream=codec_name,profile,sample_rate,channels,bit_rate "${filepath}"`;
    const { stdout } = await execCommand(command);
    const data = JSON.parse(stdout);

    const durationSeconds = parseFloat(data.format?.duration);
    if (!Number.isFinite(durationSeconds)) {
        throw new Error(`Could not read duration from '${filepath}'`);
    }
    const durationInMicroseconds = Math.round(durationSeconds * 1_000_000);

    const tags = data.format?.tags || {};
    const titleKey = Object.keys(tags).find((k) => k.toLowerCase() === 'title');
    let chapterTitle = titleKey ? tags[titleKey] : null;
    if (!chapterTitle) {
        const start = '- ';
        chapterTitle = filepath.slice(filepath.lastIndexOf(start) + start.length, filepath.indexOf('.m4a'));
    }

    const stream = data.streams?.[0] || null;
    const streamInfo = stream ? {
        codec_name: stream.codec_name || '',
        profile: stream.profile || '',
        sample_rate: String(stream.sample_rate || ''),
        channels: Number(stream.channels || 0),
        bit_rate: Number(stream.bit_rate || 0),
    } : null;

    return {
        duration: durationInMicroseconds,
        title: chapterTitle,
        streamInfo,
    };
}

function analyzeStreamsForCopy(streamInfos) {
    if (!streamInfos.length || streamInfos.some((s) => !s || !s.codec_name)) {
        return { canCopy: false, reason: 'missing audio stream info', targetBitrate: null };
    }

    const first = streamInfos[0];
    const bitrates = streamInfos.map((s) => s.bit_rate).filter((b) => Number.isFinite(b) && b > 0);
    const targetBitrate = bitrates.length > 0 ? Math.max(...bitrates) : null;

    for (let i = 1; i < streamInfos.length; i++) {
        const cur = streamInfos[i];
        const mismatches = [];
        if (cur.codec_name !== first.codec_name) mismatches.push(`codec (${first.codec_name} vs ${cur.codec_name})`);
        if (cur.profile !== first.profile) mismatches.push(`profile (${first.profile} vs ${cur.profile})`);
        if (cur.sample_rate !== first.sample_rate) mismatches.push(`sample_rate (${first.sample_rate} vs ${cur.sample_rate})`);
        if (cur.channels !== first.channels) mismatches.push(`channels (${first.channels} vs ${cur.channels})`);

        if (mismatches.length > 0) {
            return {
                canCopy: false,
                reason: `chapter ${i + 1} differs in ${mismatches.join(', ')}`,
                targetBitrate,
            };
        }
    }

    return {
        canCopy: true,
        summary: `${first.codec_name}${first.profile ? ` ${first.profile}` : ''}, ${first.sample_rate} Hz, ${first.channels}ch`,
        targetBitrate,
    };
}

function mergeIdenticalContigiousChapters(chapters) {
    const mergedChapters = {};
    let currentChapter = null;

    for (const [key, chapter] of Object.entries(chapters)) {
        if (currentChapter && currentChapter.title === chapter.title) {
            currentChapter.end = chapter.end;
        } else {
            if (currentChapter) {
                mergedChapters[currentChapter.key] = currentChapter;
            }
            currentChapter = { ...chapter, key };
        }
    }

    if (currentChapter) {
        mergedChapters[currentChapter.key] = currentChapter;
    }

    return mergedChapters;
}

async function makeChaptersMetadata(listAudioFiles, metadatafile) {
    console.log('Making metadata source file');

    let chapters = {};
    const streamInfos = [];
    let count = 1;

    for (const audioFile of listAudioFiles) {
        const probed = await probeAudioFile(audioFile);
        streamInfos.push(probed.streamInfo);

        chapters[`${count.toString().padStart(4, '0')}`] = {
            duration: probed.duration,
            title: probed.title,
        };
        count++;
    }

    chapters['0001'].start = 0;

    for (let n = 1; n < Object.keys(chapters).length; n++) {
        const chapter = n.toString().padStart(4, '0');
        const nextChapter = (n + 1).toString().padStart(4, '0');

        chapters[chapter].end = chapters[chapter].start + chapters[chapter].duration;
        chapters[nextChapter].start = chapters[chapter].end + 1;
    }

    const lastChapter = Object.keys(chapters).length.toString().padStart(4, '0');
    chapters[lastChapter].end = chapters[lastChapter].start + chapters[lastChapter].duration;

    chapters = mergeIdenticalContigiousChapters(chapters);

    const firstFile = listAudioFiles[0];
    const command = `ffmpeg -y -loglevel error -i "${firstFile}" -f ffmetadata "${metadatafile}"`;

    await execCommand(command);

    updateTitleWithAlbum(metadatafile);

    const chapterMetadata = Object.entries(chapters).map(([chapter, data]) => `
[CHAPTER]
TIMEBASE=1/1000000
START=${data.start}
END=${data.end}
title=${data.title}
`).join('');

    fs.appendFileSync(metadatafile, chapterMetadata);
    console.log(chapterMetadata);

    return analyzeStreamsForCopy(streamInfos);
}

async function concatenateAllToOneWithChapters(metadatafile, listAudioFiles, streamAnalysis) {
    const filename = `${title}.m4a`;
    console.log(`Concatenating chapters to ${filename}`);

    const cover = 'cover.jpg';
    const hasCover = fs.existsSync(cover);

    let audioCodecArgs;
    if (streamAnalysis?.canCopy) {
        console.log(`All chapters share matching audio (${streamAnalysis.summary}); stream copying without re-encoding`);
        audioCodecArgs = '-c:a copy';
    } else {
        const bitrateArg = streamAnalysis?.targetBitrate ? ` -b:a ${streamAnalysis.targetBitrate}` : '';
        console.log(`Audio stream mismatch (${streamAnalysis?.reason || 'unknown'}); re-encoding audio${bitrateArg ? ` at ${Math.round(streamAnalysis.targetBitrate / 1000)}k` : ''}`);
        audioCodecArgs = `-c:a aac${bitrateArg}`;
    }

    if (hasCover) {
        console.log('Adding cover image');
        await spawnCommand(
            `ffmpeg -hide_banner -y -f concat -safe 0 -i "${listAudioFiles}" -i "${metadatafile}" -i "${cover}" -map 0:a -map 2:v -map_metadata 1 -map_chapters 1 ${audioCodecArgs} -c:v copy -disposition:v attached_pic -movflags +faststart "${filename}"`
        );
    } else {
        console.log('No cover.jpg found; repacking without cover image');
        await spawnCommand(
            `ffmpeg -hide_banner -y -f concat -safe 0 -i "${listAudioFiles}" -i "${metadatafile}" -map 0:a -map_metadata 1 -map_chapters 1 ${audioCodecArgs} -movflags +faststart "${filename}"`
        );
    }

    fs.renameSync(filename, path.join('..', filename));
}

function createFileList(listAudioFiles, listFilePath){
    if (fs.existsSync(listFilePath)) {
        fs.unlinkSync(listFilePath);
    }
    
    let i = 0;
    for (const audioFile of listAudioFiles) {
        //FFMPEG escapes just don't work, so we have to replace the single quote with a different character
        const audioFileSafe = audioFile.replaceAll("'", "’");
        if(audioFileSafe !== audioFile){
            fs.renameSync(audioFile, audioFileSafe);
        }
        fs.appendFileSync(listFilePath, `file '${audioFileSafe}'\n`);
    }
}

module.exports = {
    parseBookInfo,
    getBookDisplayName,
    setWindowTitle,
    analyzeStreamsForCopy,
};

if (require.main === module) {
    console.log(process.argv);

    if (!process.argv[2]) {
        console.error('Usage: node repack.js <book_folder>');
        process.exit(1);
    }

    const folder = path.resolve(process.argv[2].replace(/"/g, ''));
    title = path.basename(folder).replace(/"/g, '');
    windowTitle = getBookDisplayName(title);
    setWindowTitle(windowTitle);
    console.log(title);

    let listAudioFiles = fs.readdirSync(folder).filter(f => f.includes('.m4a'));

    // Make sure we don't include any temp files in case we crashed previously
    listAudioFiles = listAudioFiles.filter(f => f !== 'i.m4a' && f !== `${title}.m4a`);

    listAudioFiles.sort();

    if (listAudioFiles.length === 0) {
        console.error(`No .m4a chapter files found in '${folder}'`);
        process.exit(1);
    }

    const metadataFilePath ='combined.metadata.txt';
    const listFilePath ='list_audio_files.txt';

    process.chdir(folder)

    makeChaptersMetadata(listAudioFiles, metadataFilePath)
        .then((streamAnalysis) => {
            createFileList(listAudioFiles, listFilePath);
            return concatenateAllToOneWithChapters(metadataFilePath, listFilePath, streamAnalysis);
        })
        .then(() => {
           console.log("Completed successfully")
           console.log("🐤.🪦");
        })
        .catch((error) => {
            console.error(error);
            process.exitCode = 1;
        });
}
