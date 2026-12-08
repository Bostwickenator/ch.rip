const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getBookDisplayName, setWindowTitle } = require('./repack');

const DEFAULT_CONCURRENCY = Math.min(4, Math.max(1, os.cpus().length));
const REPACK_SCRIPT = path.join(__dirname, 'repack.js');

function printUsage() {
    console.log(`Usage: node repack-all.js <books_folder> [options]

Fans out one repack.js instance per book folder in parallel,
running up to N books at a time.

Options:
  -c, --concurrency <n>  Max books to repack at once (default: ${DEFAULT_CONCURRENCY})
  --force                Repack even if <book_folder>.m4a already exists
  --dry-run              List book folders that would be repacked without running
  -h, --help             Show this help message`);
}

function parseArgs(argv) {
    const options = {
        folder: null,
        concurrency: DEFAULT_CONCURRENCY,
        force: false,
        dryRun: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '-h' || arg === '--help') {
            options.help = true;
        } else if (arg === '--force') {
            options.force = true;
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '-c' || arg === '--concurrency') {
            const next = argv[++i];
            const parsed = Number.parseInt(next, 10);
            if (!next || !Number.isInteger(parsed) || parsed < 1 || String(parsed) !== next.trim()) {
                throw new Error(`Invalid concurrency value: '${next ?? ''}'. Must be a positive integer.`);
            }
            options.concurrency = parsed;
        } else if (arg.startsWith('--concurrency=')) {
            const raw = arg.slice('--concurrency='.length);
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== raw.trim()) {
                throw new Error(`Invalid concurrency value: '${raw}'. Must be a positive integer.`);
            }
            options.concurrency = parsed;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: '${arg}'`);
        } else if (!options.folder) {
            options.folder = arg.replace(/"/g, '');
        } else {
            throw new Error(`Unexpected extra argument: '${arg}'`);
        }
    }

    return options;
}

function isBookFolder(folderPath, folderName) {
    let entries;
    try {
        entries = fs.readdirSync(folderPath);
    } catch {
        return false;
    }

    const audioFiles = entries.filter(
        (f) => f.includes('.m4a') && f !== 'i.m4a' && f !== `${folderName}.m4a`
    );
    return audioFiles.length > 0;
}

function discoverBookFolders(parentDir, { force = false } = {}) {
    const resolvedParent = path.resolve(parentDir);
    if (!fs.existsSync(resolvedParent) || !fs.statSync(resolvedParent).isDirectory()) {
        throw new Error(`Folder does not exist or is not a directory: '${resolvedParent}'`);
    }

    const entries = fs.readdirSync(resolvedParent, { withFileTypes: true });
    const toProcess = [];
    const skippedExisting = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) {
            continue;
        }
        if (entry.name.startsWith('.') || entry.name === 'node_modules') {
            continue;
        }

        const fullPath = path.join(resolvedParent, entry.name);
        if (!isBookFolder(fullPath, entry.name)) {
            continue;
        }

        const outputFile = path.join(resolvedParent, `${entry.name}.m4a`);
        const book = {
            folderPath: fullPath,
            folderName: entry.name,
            displayName: getBookDisplayName(entry.name),
            outputFile,
        };

        if (!force && fs.existsSync(outputFile)) {
            skippedExisting.push(book);
        } else {
            toProcess.push(book);
        }
    }

    toProcess.sort((a, b) => a.folderName.localeCompare(b.folderName));
    skippedExisting.sort((a, b) => a.folderName.localeCompare(b.folderName));

    return { resolvedParent, toProcess, skippedExisting };
}

function runRepack(bookFolder, repackScript = REPACK_SCRIPT, activeChildren = null) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [repackScript, bookFolder], {
            stdio: ['ignore', 'ignore', 'pipe'],
            cwd: path.dirname(repackScript),
            env: {
                ...process.env,
                CHRIP_NO_WINDOW_TITLE: '1',
            },
        });

        if (activeChildren) {
            activeChildren.add(child);
        }

        let stderr = '';
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });

        child.on('error', (err) => {
            if (activeChildren) {
                activeChildren.delete(child);
            }
            reject(err);
        });

        child.on('exit', (code) => {
            if (activeChildren) {
                activeChildren.delete(child);
            }
            resolve({
                code: code ?? 1,
                stderr: stderr.trim(),
            });
        });
    });
}

async function runPool(books, concurrency, runner, { parentName } = {}) {
    let nextIndex = 0;
    let completed = 0;
    let stopping = false;
    const activeChildren = new Set();
    const succeeded = [];
    const failed = [];

    const onSigInt = () => {
        if (stopping) {
            console.log('\nForce exiting...');
            for (const child of activeChildren) {
                try {
                    child.kill();
                } catch {
                    // ignore
                }
            }
            process.exit(130);
        }
        stopping = true;
        console.log('\nCtrl+C received: waiting for active repack jobs to finish (press Ctrl+C again to exit immediately)...');
    };
    process.on('SIGINT', onSigInt);

    const updateProgressTitle = () => {
        const suffix = parentName ? ` - ${parentName}` : '';
        setWindowTitle(`repack-all (${completed}/${books.length})${suffix}`);
    };
    updateProgressTitle();

    async function worker() {
        while (!stopping) {
            const index = nextIndex++;
            if (index >= books.length) {
                return;
            }

            const book = books[index];
            const label = `[${index + 1}/${books.length}]`;
            console.log(`${label} Starting: ${book.displayName}`);

            try {
                const result = await runner(book.folderPath, REPACK_SCRIPT, activeChildren);
                completed++;
                updateProgressTitle();

                if (result.code === 0) {
                    console.log(`${label} Completed: ${book.displayName}`);
                    succeeded.push(book);
                } else {
                    console.error(`${label} Failed (exit code ${result.code}): ${book.displayName}`);
                    if (result.stderr) {
                        console.error(`  ${result.stderr}`);
                    }
                    failed.push({ book, code: result.code, error: result.stderr });
                }
            } catch (err) {
                completed++;
                updateProgressTitle();
                console.error(`${label} Error running repack for ${book.displayName}: ${err.message}`);
                failed.push({ book, code: 1, error: err.message });
            }
        }
    }

    try {
        const workerCount = Math.min(concurrency, books.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
        process.removeListener('SIGINT', onSigInt);
    }

    return { succeeded, failed, stopped: stopping };
}

async function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(err.message);
        printUsage();
        process.exit(1);
    }

    if (options.help || !options.folder) {
        printUsage();
        process.exit(options.help ? 0 : 1);
    }

    let discovered;
    try {
        discovered = discoverBookFolders(options.folder, { force: options.force });
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }

    const { resolvedParent, toProcess, skippedExisting } = discovered;

    for (const book of skippedExisting) {
        console.log(`Skipping (already repacked): ${book.displayName}`);
    }

    if (toProcess.length === 0) {
        if (skippedExisting.length > 0) {
            console.log(`All ${skippedExisting.length} book folder(s) in '${resolvedParent}' are already repacked. Use --force to repack them.`);
        } else {
            console.log(`No book folders containing .m4a files found in '${resolvedParent}'.`);
        }
        return;
    }

    if (options.dryRun) {
        console.log(`Found ${toProcess.length} book folder(s) to repack (concurrency: ${options.concurrency}):`);
        for (const [i, book] of toProcess.entries()) {
            console.log(`  ${i + 1}. ${book.displayName} (${book.folderName})`);
        }
        return;
    }

    console.log(
        `Found ${toProcess.length} book folder(s). Running up to ${options.concurrency} repack job(s) at a time...`
    );

    const { succeeded, failed, stopped } = await runPool(
        toProcess,
        options.concurrency,
        runRepack,
        { parentName: path.basename(resolvedParent) }
    );

    console.log('');
    console.log(
        `Finished: ${succeeded.length} succeeded, ${failed.length} failed` +
        (skippedExisting.length > 0 ? `, ${skippedExisting.length} skipped` : '') +
        (stopped ? ' (stopped early)' : '')
    );

    if (failed.length > 0) {
        console.error('\nFailed books (re-run individually to inspect output):');
        for (const item of failed) {
            console.error(`  node repack.js "${item.book.folderPath}"`);
        }
        process.exitCode = 1;
    }
}

module.exports = {
    parseArgs,
    discoverBookFolders,
    runRepack,
    runPool,
};

if (require.main === module) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
