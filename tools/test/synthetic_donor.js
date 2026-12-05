'use strict';
/**
 * A made-up donor for the linker and deploy tests: a browserify bundle
 * (browserify's own prelude, MIT) whose modules stand in for the oap-sdk
 * under the paths and require names the real one has. No SDK code.
 *
 *   const donor = require('<repo>/tools/test/synthetic_donor.js');
 *   donor.bundle()            the bundle text
 *   donor.tgz(file, opts)     an OAP package holding it as javascript/app.js
 *                             (opts.version: the oap-sdk version its package.json names;
 *                             opts.main: its package.json main, javascript/entry.js holding ENTRY)
 *   donor.ENTRY               a stand-in entry point: runs the bundle runnerConfig.json names
 *   donor.fastTgz(file)       a donor with fastBundle(), a made-up oap-sdk shaped for a fast start
 *   donor.fastKnown([ids], noStart)  the KNOWN_SDK entries its modules would have
 */
const fs = require('fs');
const { tgz } = require('../oap_pack.js');

const PRELUDE = '(function(){function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;' +
    'if(!f&&c)return c(i,!0);if(u)return u(i,!0);var a=new Error("Cannot find module \'"+i+"\'");throw a.code="MODULE_NOT_FOUND",a}' +
    'var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){var n=e[i][1][r];return o(n||r)},p,p.exports,r,e,n,t)}' +
    'return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}return r})()';

/* 1: the donor app's own entry; 2-4: the core; 5: reached only through a
 * relative require; 6: in no closure. */
const MODULES = [
    [1, 'const OnlineApp=require("oap-sdk/src/core/OnlineApp.js");const logging=require("oap-sdk/src/logging/logging");' +
        'const b=require("oap-sdk/src/someip/someipBuilders.js");const b2=require("oap-sdk/src/someip/someipBuilders");',
    '{"oap-sdk/src/core/OnlineApp.js":2,"oap-sdk/src/logging/logging":3,"oap-sdk/src/someip/someipBuilders.js":4,' +
        '"oap-sdk/src/someip/someipBuilders":4}'],
    [2, '"use strict";const logging_1=require("../logging/logging");const err=require("../errors/SDKError");' +
        'class OnlineApp{constructor(name){this.name=name;this.log=logging_1.getLogger()}}' +
        'exports.OnlineApp=OnlineApp;exports.SDKError=err.SDKError;',
    '{"../logging/logging":3,"../errors/SDKError":5}'],
    [3, '"use strict";const path=require("path");exports.getLogger=function(){return{info:function(){}}};exports.sep=path.sep;',
        '{"path":undefined}'],
    [4, '"use strict";const events=require("events");exports.someipBuilders={emitter:function(){return new events.EventEmitter()}};',
        '{"events":undefined}'],
    [5, '"use strict";class SDKError extends Error{}exports.SDKError=SDKError;', '{}'],
    [6, '"use strict";exports.unused=true;', '{}']
];

function bundle() {
    return `${PRELUDE}({${MODULES.map((m) => `${m[0]}:[function(require,module,exports){\n${m[1]}\n},${m[2]}]`).join(',')}},{},[1]);\n`;
}

const ENTRY = "'use strict';\nconst path = require('path');\n" +
    "const config = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'runnerConfig.json'), 'utf8'));\n" +
    'require(path.join(__dirname, config.JS_RELATIVE_PATH));\n';

function tgzFile(file, opts) {
    opts = opts || {};
    const pkg = { name: 'donor_app', version: '1.0.0', dependencies: { 'oap-sdk': opts.version || '9.8.7' } };
    const files = [{ name: 'javascript/app.js', data: Buffer.from(bundle()), mode: 0o644 }];
    if (opts.main) {
        pkg.main = opts.main;
        files.push({ name: 'javascript/entry.js', data: Buffer.from(ENTRY), mode: 0o644 });
    }
    files.push({ name: 'package.json', data: Buffer.from(JSON.stringify(pkg)), mode: 0o644 });
    fs.writeFileSync(file, tgz(files, 1700000000));
    return file;
}

/* A made-up oap-sdk shaped where a fast start looks (tools/oap_link.js
 * fastSdk): OnlineApp starts with joynr, then its AppStatus service, then
 * its RHMI application, whose CurrentVehicleUnits asks for its proxies at
 * init; joynr reaches it through the joynr loader, the proxy factory, a
 * generated type and joynrUtils; two modules take full lodash. Each module
 * records what it is asked for in global.sdkLog. */
const FAST = {
    1: ['const OnlineApp=require("oap-sdk/src/core/OnlineApp.js");require("oap-sdk/src/logging/logging");' +
        'require("oap-sdk/src/someip/someipBuilders");',
    { 'oap-sdk/src/core/OnlineApp.js': 2, 'oap-sdk/src/logging/logging': 3, 'oap-sdk/src/someip/someipBuilders': 4 }],
    2: ['"use strict";const {loadJoynr}=require("../joynr/loadJoynr"),JoynrProxyFactory=require("../joynr/JoynrProxyFactory"),' +
        'StartReason=require("../internal/StartReason"),CurrentVehicleUnits=require("../core/CurrentVehicleUnits"),' +
        'RegisteredEntryPoint=require("../rhmi/RegisteredEntryPoint"),Factory=require("../rhmi/RhmiApplicationFactory"),' +
        'get=require("lodash/get"),events=require("events");' +
        'const log=(m)=>{(global.sdkLog=global.sdkLog||[]).push(m)};' +
        'class OnlineApp extends events.EventEmitter{constructor(){super();this.startReason=StartReason.UNKNOWN;this._started=false}' +
        'loadJoynr(){return loadJoynr().then(j=>this.loadedJoynr=j)}' +
        'start(){if(this._started)return Promise.reject(new Error("started"));this._started=true;log("start");' +
        'return this.loadJoynr().then(()=>{this.joynrProxyFactory=new JoynrProxyFactory({loadedJoynr:this.loadedJoynr});' +
        'return this._createAppStatusService()}).then(()=>{const i=process.argv.indexOf("--startReason");' +
        'if(i>=0)this.startReason=process.argv[i+1];return this._createRhmiApplication()}).then(()=>{log("started");' +
        'this.entry=new RegisteredEntryPoint();this.emit("initialized");return this})}' +
        '_createAppStatusService(){log("status");return Promise.resolve()}' +
        '_createRhmiApplication(){log("rhmi "+this.startReason);this.currentVehicleUnits=new CurrentVehicleUnits({currentUnits:{language:"en_GB"}});' +
        'return Promise.resolve().then(()=>this.currentVehicleUnits.init()).then(()=>{this.factory=Factory.make({a:{b:1}})})}' +
        'initialized(){log("initialized");return Promise.resolve()}' +
        'shutdown(){return this.loadedJoynr.terminateAllSubscriptions()}}module.exports=OnlineApp;',
    { '../joynr/loadJoynr': 10, '../joynr/JoynrProxyFactory': 11, '../internal/StartReason': 12, '../core/CurrentVehicleUnits': 13,
        '../rhmi/RegisteredEntryPoint': 14, '../rhmi/RhmiApplicationFactory': 17, 'lodash/get': 20, events: undefined }],
    3: ['"use strict";exports.getLogger=function(){return{info:function(){}}};', {}],
    4: ['"use strict";exports.buildTypedProxy=function(){return Promise.resolve({})};', {}],
    10: ['"use strict";const joynr=require("joynr"),_=require("lodash");' +
        'exports.loadJoynr=function(){(global.sdkLog=global.sdkLog||[]).push("joynr loaded "+_.version);return Promise.resolve(joynr.runtime)};',
    { joynr: 30, lodash: 21 }],
    11: ['"use strict";const joynr=require("joynr");module.exports=function JoynrProxyFactory(o){this.joynr=joynr;this.o=o};', { joynr: 30 }],
    12: ['"use strict";module.exports={ENTRY_POINT:"ENTRY_POINT",UNKNOWN:"UNKNOWN"};', {}],
    13: ['"use strict";class CurrentVehicleUnits{constructor(options){this.options=Object.assign({},options)}' +
        'init(){const p=this.initCurrentUnitProxies();return this.options.currentUnits?Promise.resolve(this):p.then(()=>this)}' +
        'initCurrentUnitProxies(){(global.sdkLog=global.sdkLog||[]).push("units");return Promise.resolve()}}module.exports=CurrentVehicleUnits;', {}],
    14: ['"use strict";const E=require("../../src-gen/joynr/com/bmwgroup/appgateway/hmi/EntryPointTypes/EntryPointError"),' +
        'u=require("../utils/joynrUtils");module.exports=function RegisteredEntryPoint(){this.same=E.UNKNOWN_STATE_ID.equals(E.UNKNOWN_STATE_ID)&&' +
        '!E.UNKNOWN_STATE_ID.equals(E.INTERNAL_ERROR);this.error=u.createApplicationException(E.INTERNAL_ERROR)};',
    { '../../src-gen/joynr/com/bmwgroup/appgateway/hmi/EntryPointTypes/EntryPointError': 15, '../utils/joynrUtils': 16 }],
    15: ['var joynr=require("joynr");function EntryPointError(s){if(!(this instanceof EntryPointError))return new EntryPointError(s);' +
        'Object.defineProperty(this,"_typeName",{enumerable:!0,value:"joynr.EntryPointError"});this.name=s.name;this.value=s.value}' +
        'EntryPointError.prototype=new joynr.JoynrObject;EntryPointError.prototype.constructor=EntryPointError;' +
        'joynr.util.GenerationUtil.addEqualsEnum(EntryPointError);EntryPointError.UNKNOWN_STATE_ID=new EntryPointError({name:"UNKNOWN_STATE_ID",value:"UNKNOWN_STATE_ID"});' +
        'EntryPointError.INTERNAL_ERROR=new EntryPointError({name:"INTERNAL_ERROR",value:"INTERNAL_ERROR"});' +
        'joynr.addType("joynr.EntryPointError",EntryPointError,!0);module.exports=EntryPointError;', { joynr: 30 }],
    16: ['"use strict";const A=require("joynr/joynr/exceptions/ApplicationException");' +
        'exports.createApplicationException=function(error){return new A({error:error,detailMessage:"see error"})};',
    { 'joynr/joynr/exceptions/ApplicationException': 31 }],
    17: ['"use strict";const lodash_1=require("lodash");exports.make=function(o){return lodash_1.get(o,"a.b")};', { lodash: 21 }],
    20: ['"use strict";module.exports=function get(o,p){return p.split(".").reduce((x,k)=>x&&x[k],o)};', {}],
    21: ['"use strict";module.exports={version:"full",get:require("./get"),pad:"' + 'x'.repeat(2000) + '"};', { './get': 20 }],
    30: ['"use strict";require("./libjoynr-deps");function JoynrObject(){}' +
        'module.exports={JoynrObject,runtime:{terminateAllSubscriptions:()=>Promise.resolve()},' +
        'util:{GenerationUtil:{addEqualsEnum:function(E){E.prototype.equals=function(o){return this.name===o.name}}}},addType:function(){}};',
    { './libjoynr-deps': 32 }],
    31: ['"use strict";module.exports=function ApplicationException(s){Object.assign(this,s)};', {}],
    32: ['"use strict";exports.deps=true;', {}]
};

/* FAST with its generated enum in oap-sdk 50.24.2's shape: a class on
 * joynr's JoynrEnum (super(name, value)), which extends JoynrObject. */
const FAST50 = Object.assign({}, FAST, {
    15: ['"use strict";const JoynrEnum=require("joynr/joynr/types/JoynrEnum");class EntryPointError extends JoynrEnum{' +
        'constructor({name:name,value:value}){super(name,value),this._typeName="joynr.EntryPointError"}}' +
        'EntryPointError._typeName="joynr.EntryPointError";EntryPointError.UNKNOWN_STATE_ID=new EntryPointError({name:"UNKNOWN_STATE_ID",value:"UNKNOWN_STATE_ID"});' +
        'EntryPointError.INTERNAL_ERROR=new EntryPointError({name:"INTERNAL_ERROR",value:"INTERNAL_ERROR"});module.exports=EntryPointError;',
    { 'joynr/joynr/types/JoynrEnum': 33 }],
    33: ['"use strict";const JoynrObject=require("./JoynrObject");class JoynrEnum extends JoynrObject{constructor(name,value){super(),' +
        'this.name=name,this.value=value}equals(other){return this===other||null!=other&&(void 0!==other._typeName&&' +
        'this._typeName===other._typeName&&(this.name===other.name&&this.value===other.value))}}module.exports=JoynrEnum;',
    { './JoynrObject': 34 }],
    34: ['"use strict";require("../../libjoynr-deps");module.exports=class JoynrObject{};', { '../../libjoynr-deps': 32 }]
});
const SHAPES = { '24.10.2': FAST, '50.24.2': FAST50 };

function fastBundle(shape) {
    const mods = SHAPES[shape || '24.10.2'];
    return `${PRELUDE}({${Object.keys(mods).map((id) =>
        `${id}:[function(require,module,exports){\n${mods[id][0]}\n},${JSON.stringify(mods[id][1])}]`).join(',')}},{},[1]);\n`;
}

/* The KNOWN_SDK entries fastBundle()'s modules would have, by id: what a
 * test adds to tools/oap_link.js's to make it a known form; noStart: its
 * OnlineApp one FAST_START is not written for. */
function fastKnown(ids, noStart, shape) {
    const mods = SHAPES[shape || '24.10.2'];
    const crypto = require('crypto');
    const as = { 2: 'keep', 10: 'loadJoynr', 11: 'joynrFactory', 13: 'keep', 14: 'keep', 15: 'keep', 16: 'keep',
        17: ['keep', { lodash: ['get'] }] };
    const paths = { 2: 'src/core/OnlineApp.js', 13: 'src/core/CurrentVehicleUnits.js' };
    const out = {};
    (ids || Object.keys(as)).forEach((id) => {
        const a = [].concat(as[id]);
        out[crypto.createHash('sha256').update(`function(require,module,exports){\n${mods[id][0]}\n}`).digest('hex')] =
            Object.assign({ sdk: 'synthetic', path: paths[id] || `module ${id}`, as: a[0] }, a[1] ? { deps: a[1] } : {},
                Number(id) === 2 && !noStart ? { start: true } : {});
    });
    return out;
}

function fastTgz(file, shape) {
    const pkg = { name: 'fast_donor', version: '1.0.0', dependencies: { 'oap-sdk': '9.9.9' } };
    fs.writeFileSync(file, tgz([{ name: 'javascript/app.js', data: Buffer.from(fastBundle(shape)), mode: 0o644 },
        { name: 'package.json', data: Buffer.from(JSON.stringify(pkg)), mode: 0o644 }], 1700000000));
    return file;
}

module.exports = { bundle, tgz: tgzFile, ENTRY, fastBundle, fastKnown, fastTgz };
