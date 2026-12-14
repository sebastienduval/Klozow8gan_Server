const express = require('express');
const sqlite = require('node:sqlite');
const path = require('path');
const cors = require('cors');
const { db_to_csv, csv_to_json } = require('./db_tools');
const { generateQuizIndex } = require('./generate_quiz_index');
const fs = require('node:fs');
const { v4: uuidv4 } = require('uuid');
const { execSync } = require('child_process');

const Database = sqlite.Database || sqlite.DatabaseSync;

const app = express();
const PORT = 3000;

// Middleware to parse incoming JSON payloads
app.use(express.json());
app.use(cors());

// Connect to the database and enforce foreign keys
const db = new Database(path.join(__dirname, 'dictionary.db'), {
    enableForeignKeyConstraints: true,
});
db.exec('PRAGMA foreign_keys = ON;');

function runTransaction(fn) {
    db.exec('BEGIN');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        try {
            db.exec('ROLLBACK');
        } catch (_) {
            // Ignore rollback errors if no active transaction remains
        }
        throw error;
    }
}

// Escape LIKE metacharacters so user input is treated literally.
function escapeLike(str) {
    return String(str).replace(/[\\%_]/g, '\\$&');
}

// ---------------------------------------------------------
// CREATE: Add a new word
// ---------------------------------------------------------
app.post('/api/words', (req, res) => {
    const {
        abenaki,
        french,
        type,
        source,
        alternative_source,
        infinitive,
    } = req.body;

    console.log(req.body);
    console.log(abenaki + " " + french + " " + type);

    // Basic validation
    if (!abenaki || !french || !type) {
        return res.status(400).json({ error: 'Missing required fields.' });
    }

    try {
        const stmt = db.prepare(`
            INSERT INTO words 
            (abenaki, french, type, source, alternative_source, infinitive) 
            VALUES (?, ?, ?, ?, ?, ?)
        `);

        const info = stmt.run(
            abenaki,
            french,
            type,
            source || null,
            alternative_source || null,
            infinitive || null
        );

        res.status(201).json({
            message: 'Word added successfully',
            word_id: info.lastInsertRowid,
        });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// READ: Fetch a single word by id
// ---------------------------------------------------------
app.get('/api/words/:id', (req, res) => {
    const { id } = req.params;

    try {
        const stmt = db.prepare('SELECT * FROM words WHERE id = ?');
        const row = stmt.get(id);

        if (!row) {
            return res.status(404).json({ error: 'Word not found' });
        }

        res.json(row);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// SEARCH: List words matching a query
//          Supports basic "starts with" and "ends with"
//          GET /api/words/search?starts=...&ends=...
//          (also accepts ?q={starts, ends} style params)
// ---------------------------------------------------------
app.get('/api/search/', (req, res) => {
    // Express parses complex query strings into objects, so support both
    // ?starts=foo&ends=bar and ?q={starts, ends} styles.
    let startsWith = null;
    let endsWith = null;
    let language = "abenaki";

    const raw = req.query;
    if (raw && typeof raw === 'object') {
        startsWith = raw.starts || null;
        endsWith = raw.ends || null;
        if (raw.language == "abenaki" || raw.language == "french") {
            language = raw.language;
        } else {
            return res.status(404).json({ error: 'Invalid language.' });
        }
    } else if (typeof raw === 'string') {
        startsWith = raw || null;
    }

    // No filter provided -> return every word.
    if (!startsWith && !endsWith) {
        let sql = 'SELECT * FROM words';
        sql += ' ORDER BY ' + language + ' COLLATE NOCASE ASC';
        let query = db.prepare(sql);

        try {
            const rows = query.all();
            res.json(rows);
        } catch (error) {
            res.status(500).json({ error: 'Database error', details: error.message });
        }
        return;
    }

    let sql = 'SELECT * FROM words WHERE 1 = 1';
    const params = [];

    if (startsWith) {
        sql += ' AND ' + language + ' LIKE ?';
        params.push(escapeLike(startsWith) + '%');
    }
    if (endsWith) {
        sql += ' AND ' + language + ' LIKE ?';
        params.push('%' + escapeLike(endsWith));
    }

    sql += ' ORDER BY ' + language + ' COLLATE NOCASE ASC';

    let query = db.prepare(sql);

    try {
        const rows = query.all(...params);
        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// UPDATE: Modify an existing word
// ---------------------------------------------------------
app.put('/api/words/:id', (req, res) => {
    const { id } = req.params;
    const {
        abenaki,
        french,
        type,
        source,
        alternative_source,
        infinitive,
    } = req.body;

    try {
        const stmt = db.prepare(`
            UPDATE words 
            SET abenaki = COALESCE(?, abenaki),
                french = COALESCE(?, french),
                type = COALESCE(?, type),
                source = COALESCE(?, source),
                alternative_source = COALESCE(?, alternative_source),
                infinitive = COALESCE(?, infinitive)
            WHERE id = ?
        `);

        // COALESCE allows partial updates (if a field is undefined, it keeps the old value)
        const info = stmt.run(
            abenaki,
            french,
            type,
            source,
            alternative_source,
            infinitive,
            id
        );

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Word not found' });
        }

        res.json({ message: 'Word updated successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// DELETE: Remove a word
// ---------------------------------------------------------
app.delete('/api/words/:id', (req, res) => {
    const { id } = req.params;

    try {
        console.log(id);

        const stmt = db.prepare('DELETE FROM words WHERE id = ?');
        const info = stmt.run(id);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Word not found' });
        }

        // Note: Because we used 'ON DELETE CASCADE' in our schema,
        // this will also automatically delete any links in the word_categories table.
        res.json({ message: 'Word deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// Helper function definition (kept outside the handler for clarity)
async function commitAndPushDict(repo_path, file, branch) {
    const message = 'Update ' + file + ' to ' + branch;

    try {
        let env = { cwd: repo_path, encoding: 'utf-8' };
        // 1. Stage the file
        execSync(`git add ${file}`, env);

        // 2. Check if there are actually changes to commit
        const status = execSync('git status --porcelain', env).toString();
        if (!status.includes(file)) {
            console.log(`No changes detected in ${file}. Skipping commit.`);
            return;
        }

        // 3. Commit the file
        execSync(`git commit -m "${message}"`, env);

        // 4. Push to remote
        const pushOutput = execSync(`git push origin ${branch}`, {
            cwd: repo_path,
            encoding: 'utf-8',
            stdio: 'pipe',
        }).toString();
        console.log('Push complete:\n', pushOutput);
    } catch (error) {
        console.error('Git operation failed:', error.message);

        if (error.stderr) {
            console.error('Git error details:\n', error.stderr.toString());
        }
        throw error;
    }
}

// ---------------------------------------------------------
// PUT: Export the dictionary.
// ---------------------------------------------------------
app.put('/api/export', (req, res) => {
    try {
        const export_folder = "../Klozow8gan_Web/";
        const csv_filepath = export_folder + uuidv4() + ".csv";
        const json_filepath = export_folder + "Dict.json";

        console.log("Exporting Dictionary");
        db_to_csv('dictionary.db', csv_filepath);
        csv_to_json(csv_filepath, json_filepath);

        fs.unlink(csv_filepath, (err) => {
            if (err) {
                res.json({ message: 'Error while deleting ' + csv_filepath + '.' });
                throw err;
            }
            console.log(csv_filepath + ' was deleted');
        });

        commitAndPushDict("/home/sduval/repo/Klozow8gan_Web/", "Dict.json", 'main');

        res.json({ message: 'Words exported successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// QUIZZES
// ---------------------------------------------------------

// ---------------------------------------------------------
// NEW: PUT Quiz Export
// Export a full quiz structure to a JSON file.
// Example format derived from ABK-1902.2.json
// ---------------------------------------------------------
app.put('/api/quizzes/:id/export', async (req, res) => {
    const quizId = req.params.id;

    try {
        // 1. Fetch quiz data
        const quizData = fetchQuiz(quizId);
        if (!quizData) {
            return res.status(404).json({ error: 'Quiz not found' });
        }

        // 2. Build the export structure
        const wordList = quizData.words.map(word => word.abenaki);

        const exportObject = {
            title: quizData.name,
            author: quizData.author,
            wordList: wordList,
        };

        // 3. File Handling Setup
        const export_folder = "../Klozow8gan_Web/quiz/";
        const json_filepath = export_folder + `Quiz_${quizId}.json`;

        // 4. Write JSON file
        const jsonString = JSON.stringify(exportObject, null, 2);
        fs.writeFileSync(json_filepath, jsonString, 'utf-8');

        console.log(`Successfully exported quiz ${quizId} to ${json_filepath}`);

        generateQuizIndex(
            export_folder,
            export_folder + 'user_quiz_index.html',
            export_folder + 'user_quiz_index.html.template'
        );

        // 5. Git Commit and Push
        await commitAndPushDict("/home/sduval/repo/Klozow8gan_Web/quiz/", "Quiz_*.json", 'main');
        await commitAndPushDict("/home/sduval/repo/Klozow8gan_Web/quiz/", 'user_quiz_index.html', 'main');

        res.json({
            message: 'Quiz exported successfully',
            export_file: json_filepath,
            title: exportObject.title,
        });
    } catch (error) {
        console.error('Quiz Export Error:', error);
        res.status(500).json({ error: 'Failed to export quiz.', details: error.message });
    }
});

// ---------------------------------------------------------
// Helper: Fetch a full quiz with its list of words.
// ---------------------------------------------------------
function fetchQuiz(quizId) {
    const quiz = db.prepare('SELECT * FROM quiz WHERE id = ?').get(quizId);
    if (!quiz) return null;

    const words = db.prepare(`
        SELECT w.* FROM words w
        JOIN word_quiz wq ON wq.word_id = w.id
        WHERE wq.quiz_id = ?
        ORDER BY w.id ASC
    `).all(quizId);

    return { ...quiz, words };
}

// ---------------------------------------------------------
// Helper: Normalize a word entry into { word_id, quiz_id }.
// ---------------------------------------------------------
function normalizeWords(words, quizId) {
    const normalized = [];
    const seen = new Set();

    for (const item of words) {
        if (!item || item === null) continue;

        let wordId;
        if (typeof item === 'string') {
            wordId = parseInt(item, 10);
        } else {
            wordId = item.id;
        }

        if (!wordId) continue;

        const key = `${wordId}:${quizId}`;
        if (seen.has(key)) continue;
        seen.add(key);

        normalized.push({ word_id: wordId, quiz_id: quizId });
    }

    return normalized;
}

// ---------------------------------------------------------
// CREATE: Add a new quiz with a list of words
// POST /api/quizzes
// Body: { name, author, words: [{ id: 1 }] }
// ---------------------------------------------------------
app.post('/api/quizzes', (req, res) => {
    const { name, author, words } = req.body;

    // Basic validation
    if (!name || !author) {
        return res.status(400).json({ error: 'Missing required fields: name, author.' });
    }

    // Validate that every referenced word exists
    const badWords = [];
    if (words) {
        for (const item of words) {
            const wordId = typeof item === 'string' ? parseInt(item, 10) : item.id;
            if (!wordId) continue;
            const exists = db.prepare('SELECT 1 FROM words WHERE id = ?').get(wordId);
            if (!exists) badWords.push(wordId);
        }
    }
    if (badWords.length) {
        return res.status(400).json({ error: 'Unknown word ids:', words: badWords });
    }

    try {
        // Insert quiz + words atomically
        const quiz_id = runTransaction(() => {
            const createdQuizId = db.prepare('INSERT INTO quiz (name, author) VALUES (?, ?)')
                .run(name, author).lastInsertRowid;

            if (words) {
                for (const { word_id } of normalizeWords(words, createdQuizId)) {
                    db.prepare('INSERT INTO word_quiz (word_id, quiz_id) VALUES (?, ?)')
                        .run(word_id, createdQuizId);
                }
            }

            return createdQuizId;
        });

        res.status(201).json(fetchQuiz(quiz_id));
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// READ: List all quizzes (optional ?author= filter)
// GET /api/quizzes
// ---------------------------------------------------------
app.get('/api/quizzes', (req, res) => {
    const { author } = req.query;

    let where = 'WHERE 1 = 1';
    const params = [];
    if (author) {
        where += ' AND author = ?';
        params.push(author);
    }

    const sql = `SELECT * FROM quiz ${where} ORDER BY name COLLATE NOCASE ASC`;
    try {
        const quizzes = db.prepare(sql).all(...params);
        res.json(quizzes.map(q => fetchQuiz(q.id)));
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// READ: Fetch a single quiz with its words
// GET /api/quizzes/:id
// ---------------------------------------------------------
app.get('/api/quizzes/:id', (req, res) => {
    const { id } = req.params;

    try {
        const quiz = fetchQuiz(id);
        if (!quiz) {
            return res.status(404).json({ error: 'Quiz not found' });
        }
        res.json(quiz);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MODIFY: Update a quiz's name/author and/or its word list
// PUT /api/quizzes/:id
// ---------------------------------------------------------
app.put('/api/quizzes/:id', (req, res) => {
    const { id } = req.params;
    const { name, author, words, wordsToAdd, wordsToRemove } = req.body;

    try {
        // 1. Update quiz metadata (COALESCE keeps existing value if field omitted)
        const info = db.prepare(`
            UPDATE quiz
            SET name = COALESCE(?, name),
                author = COALESCE(?, author)
            WHERE id = ?
        `).run(name, author, id);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Quiz not found' });
        }

        // 2. Remove words (if requested)
        if (Array.isArray(wordsToRemove)) {
            for (const wordId of wordsToRemove) {
                if (wordId === undefined || wordId === null) continue;
                db.prepare('DELETE FROM word_quiz WHERE quiz_id = ? AND word_id = ?')
                    .run(id, wordId);
            }
        }

        // 3. Add words (if requested)
        if (Array.isArray(wordsToAdd)) {
            for (const { word_id } of normalizeWords(wordsToAdd, id)) {
                db.prepare('INSERT INTO word_quiz (word_id, quiz_id) VALUES (?, ?)')
                    .run(word_id, id);
            }
        }

        // 4. Replace entire word list (if requested)
        if (Array.isArray(words)) {
            db.prepare('DELETE FROM word_quiz WHERE quiz_id = ?').run(id);
            for (const { word_id } of normalizeWords(words, id)) {
                db.prepare('INSERT INTO word_quiz (word_id, quiz_id) VALUES (?, ?)')
                    .run(word_id, id);
            }
        }

        res.json(fetchQuiz(id));
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// DELETE: Remove a quiz (cascade-deletes its words)
// DELETE /api/quizzes/:id
// ---------------------------------------------------------
app.delete('/api/quizzes/:id', (req, res) => {
    const { id } = req.params;

    try {
        const info = db.prepare('DELETE FROM quiz WHERE id = ?').run(id);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Quiz not found' });
        }

        // ON DELETE CASCADE removes word_quiz links automatically
        res.json({ message: 'Quiz deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// ADD WORD: Add a single word to a quiz
// POST /api/quizzes/:id/words
// Body: { word: 5 }  or  { word: { id: 5, ... } }
// ---------------------------------------------------------
app.post('/api/quizzes/:id/words', (req, res) => {
    const { id } = req.params;
    const { word } = req.body;

    if (!word) {
        return res.status(400).json({ error: 'Missing "word" field.' });
    }

    const wordId = typeof word === 'string' ? parseInt(word, 10) : word.id;
    if (!wordId) {
        return res.status(400).json({ error: 'Word must have an "id".' });
    }

    const existing = db.prepare('SELECT 1 FROM word_quiz WHERE word_id = ? AND quiz_id = ?')
        .get(wordId, id);
    if (existing) {
        return res.status(409).json({ error: 'Word already in quiz' });
    }

    try {
        const info = db.prepare('INSERT INTO word_quiz (word_id, quiz_id) VALUES (?, ?)')
            .run(wordId, id);

        if (info.changes === 0) {
            return res.status(409).json({ error: 'Word already in quiz' });
        }

        res.json({ message: 'Word added to quiz', word_id: wordId, quiz_id: id });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// REMOVE WORD: Remove a single word from a quiz
// DELETE /api/quizzes/:id/words/:wordId
// ---------------------------------------------------------
app.delete('/api/quizzes/:id/words/:wordId', (req, res) => {
    const { id } = req.params;
    const { wordId } = req.params;

    try {
        const info = db.prepare('DELETE FROM word_quiz WHERE quiz_id = ? AND word_id = ?')
            .run(id, wordId);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Word not in quiz' });
        }

        res.json({ message: 'Word removed from quiz' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MORPHEMES: Find / Search morphemes
// GET /api/morphemes?q=...&morpheme=...&type=...&description=...
// ---------------------------------------------------------
function handleFindMorphemes(req, res) {
    const { q, morpheme, type, description } = req.query;

    let sql = 'SELECT * FROM morphemes WHERE 1 = 1';
    const params = [];

    if (q && String(q).trim() !== '') {
        const pattern = `%${escapeLike(String(q).trim())}%`;
        sql += ' AND (morpheme LIKE ? ESCAPE \'\\\' OR description LIKE ? ESCAPE \'\\\' OR type LIKE ? ESCAPE \'\\\')';
        params.push(pattern, pattern, pattern);
    }

    if (morpheme && String(morpheme).trim() !== '') {
        sql += ' AND morpheme LIKE ? ESCAPE \'\\\'';
        params.push(`%${escapeLike(String(morpheme).trim())}%`);
    }

    if (type && String(type).trim() !== '') {
        sql += ' AND type LIKE ? ESCAPE \'\\\'';
        params.push(`%${escapeLike(String(type).trim())}%`);
    }

    if (description && String(description).trim() !== '') {
        sql += ' AND description LIKE ? ESCAPE \'\\\'';
        params.push(`%${escapeLike(String(description).trim())}%`);
    }

    sql += ' ORDER BY morpheme COLLATE NOCASE ASC, id ASC';

    try {
        const rows = db.prepare(sql).all(...params);
        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
}

app.get('/api/morphemes/find', handleFindMorphemes);
app.get('/api/morphemes', handleFindMorphemes);

// ---------------------------------------------------------
// MORPHEMES: Read single morpheme by id
// GET /api/morphemes/:id
// ---------------------------------------------------------
app.get('/api/morphemes/:id', (req, res) => {
    const { id } = req.params;

    try {
        const row = db.prepare('SELECT * FROM morphemes WHERE id = ?').get(id);
        if (!row) {
            return res.status(404).json({ error: 'Morpheme not found' });
        }
        res.json(row);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MORPHEME-WORDS: List words linked to a morpheme
// GET /api/morphemes/:id/words
// ---------------------------------------------------------
app.get('/api/morphemes/:id/words', (req, res) => {
    const { id } = req.params;

    try {
        const morpheme = db.prepare('SELECT id FROM morphemes WHERE id = ?').get(id);
        if (!morpheme) {
            return res.status(404).json({ error: 'Morpheme not found' });
        }

        const rows = db.prepare(`
            SELECT wm.id AS link_id, w.*
            FROM word_morphemes wm
            JOIN words w ON w.id = wm.word_id
            WHERE wm.morpheme_id = ?
            ORDER BY w.abenaki COLLATE NOCASE ASC, wm.id ASC
        `).all(id);

        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MORPHEMES: Add a new morpheme
// POST /api/morphemes
// Body: { morpheme, description, type }
// ---------------------------------------------------------
app.post('/api/morphemes', (req, res) => {
    const { morpheme, description, type } = req.body;

    if (!morpheme || !description || !type) {
        return res.status(400).json({
            error: 'Missing required fields: morpheme, description, type.',
        });
    }

    try {
        const stmt = db.prepare(`
            INSERT INTO morphemes (morpheme, description, type)
            VALUES (?, ?, ?)
        `);
        const info = stmt.run(
            String(morpheme).trim(),
            String(description).trim(),
            String(type).trim()
        );

        const created = db.prepare('SELECT * FROM morphemes WHERE id = ?').get(info.lastInsertRowid);

        res.status(201).json({
            message: 'Morpheme added successfully',
            morpheme_id: info.lastInsertRowid,
            data: created,
        });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MORPHEMES: Modify an existing morpheme
// PUT /api/morphemes/:id
// Body: { morpheme?, description?, type? }
// ---------------------------------------------------------
app.put('/api/morphemes/:id', (req, res) => {
    const { id } = req.params;
    const { morpheme, description, type } = req.body;

    try {
        const stmt = db.prepare(`
            UPDATE morphemes
            SET morpheme = COALESCE(?, morpheme),
                description = COALESCE(?, description),
                type = COALESCE(?, type)
            WHERE id = ?
        `);

        const info = stmt.run(
            morpheme !== undefined ? String(morpheme).trim() : null,
            description !== undefined ? String(description).trim() : null,
            type !== undefined ? String(type).trim() : null,
            id
        );

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Morpheme not found' });
        }

        const updated = db.prepare('SELECT * FROM morphemes WHERE id = ?').get(id);

        res.json({
            message: 'Morpheme updated successfully',
            data: updated,
        });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// MORPHEMES: Remove a morpheme
// DELETE /api/morphemes/:id
// ---------------------------------------------------------
app.delete('/api/morphemes/:id', (req, res) => {
    const { id } = req.params;

    try {
        const stmt = db.prepare('DELETE FROM morphemes WHERE id = ?');
        const info = stmt.run(id);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Morpheme not found' });
        }

        res.json({ message: 'Morpheme deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// WORD-MORPHEMES: List morphemes linked to a word
// GET /api/words/:wordId/morphemes
// ---------------------------------------------------------
app.get('/api/words/:wordId/morphemes', (req, res) => {
    const { wordId } = req.params;

    try {
        const word = db.prepare('SELECT id FROM words WHERE id = ?').get(wordId);
        if (!word) {
            return res.status(404).json({ error: 'Word not found' });
        }

        const rows = db.prepare(`
            SELECT wm.id AS link_id, m.id, m.morpheme, m.description, m.type
            FROM word_morphemes wm
            JOIN morphemes m ON m.id = wm.morpheme_id
            WHERE wm.word_id = ?
            ORDER BY wm.id ASC
        `).all(wordId);

        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// WORD-MORPHEMES: Link an existing morpheme to a word
// POST /api/words/:wordId/morphemes
// Body: { morpheme_id: 12 }  (also accepts { morphemeId: 12 })
// ---------------------------------------------------------
app.post('/api/words/:wordId/morphemes', (req, res) => {
    const { wordId } = req.params;
    const rawMorphemeId = req.body.morpheme_id ?? req.body.morphemeId;
    const morphemeId = typeof rawMorphemeId === 'string'
        ? parseInt(rawMorphemeId, 10)
        : rawMorphemeId;

    if (!morphemeId || Number.isNaN(morphemeId)) {
        return res.status(400).json({ error: 'Missing or invalid "morpheme_id".' });
    }

    try {
        const word = db.prepare('SELECT id FROM words WHERE id = ?').get(wordId);
        if (!word) {
            return res.status(404).json({ error: 'Word not found' });
        }

        const morpheme = db.prepare('SELECT id FROM morphemes WHERE id = ?').get(morphemeId);
        if (!morpheme) {
            return res.status(404).json({ error: 'Morpheme not found' });
        }

        const info = db.prepare(`
            INSERT INTO word_morphemes (word_id, morpheme_id)
            VALUES (?, ?)
        `).run(wordId, morphemeId);

        res.status(201).json({
            message: 'Morpheme linked to word successfully',
            link_id: info.lastInsertRowid,
            word_id: Number(wordId),
            morpheme_id: morphemeId,
        });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// WORD-MORPHEMES: Unlink a morpheme from a word
// DELETE /api/words/:wordId/morphemes/:morphemeId
// (Removes matching link(s) for that word + morpheme pair)
// ---------------------------------------------------------
app.delete('/api/words/:wordId/morphemes/:morphemeId', (req, res) => {
    const { wordId, morphemeId } = req.params;

    try {
        const info = db.prepare(`
            DELETE FROM word_morphemes
            WHERE word_id = ? AND morpheme_id = ?
        `).run(wordId, morphemeId);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Word-morpheme link not found' });
        }

        res.json({
            message: 'Morpheme unlinked from word successfully',
            removed_count: info.changes,
        });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// ---------------------------------------------------------
// WORD-MORPHEMES: Unlink by specific link id
// DELETE /api/word-morphemes/:linkId
// ---------------------------------------------------------
app.delete('/api/word-morphemes/:linkId', (req, res) => {
    const { linkId } = req.params;

    try {
        const info = db.prepare('DELETE FROM word_morphemes WHERE id = ?').run(linkId);

        if (info.changes === 0) {
            return res.status(404).json({ error: 'Word-morpheme link not found' });
        }

        res.json({ message: 'Word-morpheme link deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: 'Database error', details: error.message });
    }
});

// Start the server
app.listen(PORT, () => {
    console.log(`🚀 API running on http://localhost:${PORT}`);
});