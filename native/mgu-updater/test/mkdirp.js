'use strict';
const fs = require('fs');
const path = require('path');

module.exports = function mkdirp(dir) {
    if (!fs.existsSync(dir)) {
        mkdirp(path.dirname(dir));
        fs.mkdirSync(dir);
    }
};
