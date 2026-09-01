/**
 *
 *
 * @author: Bernhard Lukassen
 * @licence: MIT
 * @see: {@link https://github.com/Thoregon}
 */

import fs               from 'fs';
import { DatabaseSync } from "node:sqlite";
import Event            from "./event.mjs";
import {
    localserialize,
    localdeserialize,
}                              from "/evolux.util/lib/serialize.mjs";
import { isObject, isString, isDate } from "/evolux.util/lib/objutils.mjs";

const Database       = DatabaseSync;
const getChannelsDir = () => (universe.NEULAND_STORAGE_OPT.location ?? 'data') + '/channels';

const RESEND_LIMIT = 5;

function formatDay(date) {
    if (!date) return '';
    let datePart = [
        date.getFullYear(),
        date.getMonth() + 1,
        date.getDate(),
    ].map((n, i) => n.toString().padStart(i === 0 ? 4 : 2, "0")).join("-");
    return datePart;
}

export default class Channel {

    constructor(name, spec) {
        this.name       = name;
        this.spec       = spec;
        this.events     = [];
        this._isStopped = true;
        this._listeners = [];
        this._db        = null;
    }

    static create(name, spec) {
        const channel = new this(name, spec);
        channel._initDB();
        return universe.observe(channel);
    }

    static async load(name, spec) {
        // this._initDB();
    }

    //
    // Events
    //


    //
    // Events
    //

    sendEvent(type, detail = {}) {
        if (!type) return;  // log and throw
        const event = this.buildEvent({ type, detail });
        this.send(event);
        return event;
    }

    send(event) {
        if (this._isStopped) {
            console.error(">> Channel", this.name, " send event after stop", JSON.stringify(event));
            return;
        }
        event.sent = universe.now;
        event.detail.sent = universe.now;
        this.events.push(event);
        console.log("-- Channel.send ", this.name, this.size(), event.type, event.id);
        this.emitMessage({ type: event.type, sent: event.sent, id: event.id, detail: event.detail, channel: this } );
        this._logEvent(event)
    }

    buildEvent({ type, detail } = {}) {
        const entry = Event.create({ id:`${this.name}_${universe.random(8)}`, type, detail });
        return entry;
    }

    getEvent(idx) {
        // const event = Event.create(obj);
        const event = this.events[idx];
        return event;
    }

    size() {
        return this.events.length;
    }

    last() {
        return this.size() - 1;
    }

    forEach(fn) {
        for (let i = 0; i < this.size(); i++) {
            const event = this.getEvent(i);
            fn(event, i);
        }
    }

    //
    // listeners
    //

    async emitMessage(evt) {
        try {
            for await (const listener of this._listeners) {
                try {
                    await listener(evt);
                } catch (e) {
                    console.error(">> Channel#emitMessage", evt.type, e, e.stack);
                    this._updEvent(evt, e.stack)
                }
            }
        } catch (e) {
            console.error(">> Channel#emitMessage 2", evt.type, e, e.stack);
        }
    }

    addHistoryListener(fn) {
        if (this.hasHistoryListener(fn)) return;
        this._listeners.push(fn);
    }

    removeHistoryListener(fn) {
        let i = this._listeners.indexOf(fn);
        if (i > -1) this._listeners.splice(i, 1);
    }

    hasHistoryListener(fn) {
        return this._listeners.includes(fn);
    }

    recordError(evtid, error) {
        this._updEvent(evtid, error);
    }

    getFailedEvents(includeAlreadyFailed = false) {
        // todo
        const res = this._stmterrors.all();
        if (!res || res.length === 0) return [];
        const errevents = {};
        for (const row of res) {
            const { id, object } = row;
            if (!includeAlreadyFailed && object.indexOf('recurringError') > -1) continue;
            errevents[id] = localdeserialize(object).obj;
        }
        return errevents;
    }

    getRerunFailedEvents() {
        // todo
        const res = this._stmterrors.all();
        if (!res || res.length === 0) return [];
        const errevents = {};
        for (const row of res) {
            const { id, object } = row;
            if (object.indexOf('recurringError') === -1) continue;
            errevents[id] = localdeserialize(object).obj;
        }
        return errevents;
    }

    getEventsFromDay(day) {
        if (!isDate(day)) day = new Date(day);
        const fday = formatDay(day);
        const query = `%sent'': ''s͛D|${fday}T%`;
        const stmt = this._db.prepare(`SELECT id, \"object\" FROM channel WHERE \"object\" LIKE '${query}'`)
        const res = stmt.all();
        if (!res || res.length === 0) return [];
        const events = {};
        for (const row of res) {
            const { id, object } = row;
            events[id] = localdeserialize(object).obj;
        }
        return events;
    }

    getEventFromDB(id) {
        const stmt = this._db.prepare(`SELECT id, \"object\" FROM channel WHERE id = ${id}`)
        const res = stmt.all();
        if (!res || res.length === 0) return [];
        const object = res[0]?.object;
        if (!object) return null;
        const event = localdeserialize(object).obj;
        return event;
    }

    findEventsFromDB(pattern) {
        const stmt = this._db.prepare(`SELECT id, \"object\" FROM channel WHERE \"object\" like '%${pattern}%'`)
        const res = stmt.all();
        if (!res || res.length === 0) return [];
        const events = {};
        for (const row of res) {
            const { id, object } = row;
            events[id] = localdeserialize(object).obj;
        }
        return events;
    }

    resendFailedEvents(resendAlreadyFailed = true) {
        const evts = this.getFailedEvents(resendAlreadyFailed);
        console.log("-- Channel#resendFailedEvent events found:", Object.keys(evts).length);

        Object.entries(evts).forEach(([id, event]) => {
            const errorcount = event.errorcount ?? 1;
            if (errorcount > RESEND_LIMIT) {
                console.log("-- Channel#resendFailedEvent RESEND LIMIT reached, not sent:", this.name, id, event.id, event.type);
                return;
            }
            console.log("-- Channel#resendFailedEvent:", this.name, id, event.id, event.type);
            event.resent = universe.now;
            event.detail.resent = universe.now;
            delete event.runerror;
            delete event.errordate;
            this.emitMessage({ type: event.type, sent: event.resent, id: event.id, detail: event.detail, channel: this } );
            this._updEventDB(id, event);
        })
    }

    resendEventsFromDay(day) {
        const evts = this.getEventsFromDay(day);
        console.log("-- Channel#resendEventsFromDay events found:", Object.keys(evts).length);

        Object.entries(evts).forEach(([id, event]) => {
            console.log("-- Channel#resendEventsFromDay:", this.name, id, event.id, event.type);
            event.resent = universe.now;
            event.detail.resent = universe.now;
            this.emitMessage({ type: event.type, sent: event.resent, id: event.id, detail: event.detail, channel: this } );
            this._updEventDB(id, event);
        })
    }

    resendEvent(id) {
        const event = this.getEventFromDB(id);
        if (!event) {
            console.log("-- Channel#resendEvent no event found:", id);
            return false;
        }
        console.log("-- Channel#resendEventsFromDay:", this.name, id, event.id, event.type);
        event.resent = universe.now;
        event.detail.resent = universe.now;
        this.emitMessage({ type: event.type, sent: event.resent, id: event.id, detail: event.detail, channel: this } );
        this._updEventDB(id, event);
        return true;
    }

    //
    // log
    //

    _logEvent(event) {
        if (!this._db) this._initDB();
        const ser = localserialize(event);
        this._stmtsend.run(ser);
    }

    _updEvent(evtid, error) {
        if (!this._db) this._initDB();
        const query = `SELECT id, "object" FROM channel WHERE "object" like '%''id'': ''${evtid}''%'`;
        const stmt = this._db.prepare(query);
        const res = stmt.all();
        if (!res || res.length === 0) {
            console.warn(">> Channel#updEvent: could not update the event", evtid);
            return;
        }
        const row = res[0];
        const { id, object } = row;
        const event = localdeserialize(object).obj;
        if (error) {
            if (event.errorcount) {
                event.errorcount = event.errorcount + 1;
                event.recurringError = true;
            } else {
                event.runerror = error;
                event.errordate = new Date();
                event.errorcount = 1;
            }
        }
        const ser = localserialize(event);
        this._stmtupd.run(ser, id);
    }

    _updEventDB(id, event) {
        if (!this._db) this._initDB();
        const ser = localserialize(event);
        this._stmtupd.run(ser, id);
    }

    _initDB() {
        try {
            const directory = getChannelsDir();
            if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
            const dbfile = `${directory}/${this.name}.sqlite`;
            const mkdb   = !fs.existsSync(dbfile);
            const db     = this._db = new Database(dbfile);
            universe.atDusk(() => this.closeDB(db));
            if (mkdb) this._makeDB(db);
            this._prepareStatements(db);
            console.log("** ChannelSQLite DB initialized");
        } catch (e) {
            console.error('>> ChannelSQLite ERROR', e, e.stack);
        }
    }
    
    closeDB(db) {
        if (this._dbclosed) return;
        try {
            this._dbclosed = true
            db?.close();
            console.log(">> ChannelSQLite: SQLite DB closed:", this.name);
        } catch (ignore) {
            console.error("** ChannelSQLite", ignore);
        }
    }



    _makeDB(db) {
        if (universe.nodeVersion >= 24) {
            db.exec('PRAGMA journal_mode = WAL');
        } else {
            db.pragma('journal_mode = WAL');
        }
        db.prepare(`
  CREATE TABLE IF NOT EXISTS channel (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    object TEXT NOT NULL
  )
`).run();
        db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS evtid on channel(id)`).run();
    }

    _prepareStatements(db) {
        this._stmtmax = db.prepare('SELECT max(id) FROM channel');
        this._stmtget = db.prepare('SELECT object FROM channel WHERE id = ?');
        // this._stmtgetevt = db.prepare('SELECT id, "object" FROM channel WHERE "object" like ?');
        this._stmtsend = db.prepare('INSERT INTO channel (object) VALUES (?)');
        this._stmtupd = db.prepare('UPDATE channel SET "object"=? WHERE id=?');
        this._stmterrors = db.prepare("SELECT id, \"object\" FROM channel WHERE \"object\" LIKE '%runerror'':%'");
        // this._stmtday = db.prepare("SELECT id, \"object\" FROM channel WHERE \"object\" LIKE ?");
    }


    //
    // lifecycle
    //

    async start() {
        // const directory = `${getChannelsDir()}/${this.name}`;
        // if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
        this._isStopped = false;
    }

    async store() {}

    async stop() {
        this._isStopped = true;
        this.events = [];
        // nothing more to do
        // DB will be closed at process exit
    }
}