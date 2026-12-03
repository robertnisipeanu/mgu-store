'use strict';
/**
 * The codes the owner typed for https sources (README.md, "Codes"):
 * credentials/codes.json (root, 0600), by source id:
 *
 *   { "s-3f9a": [{ "id": "1a2b3c4d", "code": "K7QF-3MXR-9TDA", "addedAt": 0 }] }
 *
 * At most MAX per source, each CODE. The id is random, never derived from
 * the code: clients name a code by it and see only its last 4 characters.
 * Node 8.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CODE } = require('./catalog');
const { writePrivate, mkdirPrivate } = require('./sources');

const MAX = 16;
const CODE_ID = /^[0-9a-f]{8}$/;
const FILE = 'codes.json';

class Codes {
    constructor(dir) {
        this.dir = dir;
        this.list = this.read();
    }

    read() {
        let doc = {};
        try {
            doc = JSON.parse(fs.readFileSync(path.join(this.dir, FILE), 'utf8'));
        } catch (e) { /* none yet */ }
        const out = {};
        Object.keys(doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}).forEach((source) => {
            const seen = new Set();
            const codes = (Array.isArray(doc[source]) ? doc[source] : []).filter((c) => c && CODE_ID.test(c.id) && CODE.test(c.code || '') &&
                !seen.has(c.code.toLowerCase()) && seen.add(c.code.toLowerCase())).slice(0, MAX).map((c) => ({ id: c.id, code: c.code, addedAt: Number(c.addedAt) || null }));
            if (codes.length) {
                out[source] = codes;
            }
        });
        return out;
    }

    save() {
        mkdirPrivate(this.dir);
        fs.chmodSync(this.dir, 0o700);
        writePrivate(path.join(this.dir, FILE), JSON.stringify(this.list, null, 2) + '\n');
    }

    /* A source's codes, in the order they were added. */
    of(source) {
        return (this.list[source] || []).slice();
    }

    /* Stores code for source; throws with the reason it is refused. */
    add(source, code) {
        if (!CODE.test(code || '')) {
            throw new Error('a code is 4 to 64 letters, digits or -');
        }
        const have = this.of(source);
        if (have.some((c) => c.code.toLowerCase() === code.toLowerCase())) {
            throw new Error('this code is already added');
        }
        if (have.length >= MAX) {
            throw new Error(`a source takes at most ${MAX} codes`);
        }
        let id;
        do {
            id = crypto.randomBytes(4).toString('hex');
        } while (have.some((c) => c.id === id));
        this.list[source] = have.concat([{ id, code, addedAt: Date.now() }]);
        this.save();
        return id;
    }

    /* Removes a source's code by its id; false when there is none. */
    remove(source, id) {
        const have = this.of(source);
        if (!have.some((c) => c.id === id)) {
            return false;
        }
        const left = have.filter((c) => c.id !== id);
        if (left.length) {
            this.list[source] = left;
        } else {
            delete this.list[source];
        }
        this.save();
        return true;
    }

    /* Removes every code of a source (the source is removed). */
    removeSource(source) {
        if (this.list[source]) {
            delete this.list[source];
            this.save();
        }
    }
}

module.exports = { Codes, MAX };
