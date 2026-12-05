// js/hmi_template.js under a stand-in identifier table (every name known, its number made from the name): the default
// template is the published one byte for byte, its box and page kind are options, and what they refuse is one line
// with exit status 2 (test_hmi.sh runs the program itself).
'use strict';
const crypto = require('crypto');
const { template, parseArea, parsePage, DEFAULT_AREA, PAGES } = require('../js/hmi_template.js');

let checks = 0;
function check(name, ok) {
    checks++;
    if (!ok) {
        console.error('FAIL: ' + name);
        process.exit(1);
    }
}
const throwsUsage = (f) => {
    try {
        f();
    } catch (e) {
        return e.usage === true && !/\n/.test(e.message);
    }
    return false;
};

const ids = { has: () => true, get: (name) => 1 + [...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 100000, 7) };
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
// the template as published: the box 104,88,1796,632 on the player page
const PUBLISHED = 'c2a31f9b1697b5ba';

check('the default template is the published one', sha(template(ids, 0x500)) === PUBLISHED);
check('the options spelled out are the default', sha(template(ids, 0x500, { area: DEFAULT_AREA, page: 'player' })) === PUBLISHED);
check('another box is another template', sha(template(ids, 0x500, { area: parseArea('0,76,1920,644') })) !== PUBLISHED);
check('another page kind is another template', sha(template(ids, 0x500, { page: 'fullscreen' })) !== PUBLISHED);
check('the box and the page kind are both in it',
    sha(template(ids, 0x500, { area: parseArea('0,76,1920,644'), page: 'fullscreen' })) !==
        sha(template(ids, 0x500, { area: parseArea('0,76,1920,644') })));
check('another surface id is another template', sha(template(ids, 0x501)) !== PUBLISHED);

check('a box is x,y,w,h', JSON.stringify(parseArea('0,76,1920,644')) === '{"x":0,"y":76,"w":1920,"h":644}');
check('spaces around the numbers are fine', JSON.stringify(parseArea(' 104, 88, 1796, 632 ')) === JSON.stringify(DEFAULT_AREA));
check('the published box is accepted', JSON.stringify(parseArea('104,88,1796,632')) === JSON.stringify(DEFAULT_AREA));
check('a box needs four numbers', throwsUsage(() => parseArea('0,76,1920')));
check('a box is whole numbers', throwsUsage(() => parseArea('0,76,abc,644')) && throwsUsage(() => parseArea('0,76,1920.5,644')));
check('a box ends at the screen bottom (y + h = 720)', throwsUsage(() => parseArea('0,76,1920,640')));
check('a box lies on the screen', throwsUsage(() => parseArea('-1,76,1920,644')) && throwsUsage(() => parseArea('104,76,1920,644')));
check('a box has a size', throwsUsage(() => parseArea('0,720,1920,0')));

check('the page kinds are player and fullscreen', Object.keys(PAGES).join() === 'player,fullscreen');
check('an unknown page kind is refused', throwsUsage(() => parsePage('wide')) && throwsUsage(() => parsePage('constructor')));
check('the template refuses an unknown page kind', throwsUsage(() => template(ids, 0x500, { page: 'wide' })));

console.log('test_hmi_template: ' + checks + ' checks pass');
