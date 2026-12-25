// A JMAP client (RFC 8620, 8621): mail over HTTP and JSON.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const CORE = 'urn:ietf:params:jmap:core', MAIL = 'urn:ietf:params:jmap:mail', SUBMISSION = 'urn:ietf:params:jmap:submission';
    const PROPERTIES = ['id', 'blobId', 'threadId', 'mailboxIds', 'keywords', 'size', 'receivedAt', 'sentAt', 'messageId', 'inReplyTo', 'references',
                        'from', 'to', 'cc', 'bcc', 'replyTo', 'subject', 'preview', 'hasAttachment'];

    const addresses = function(list) { return (list || []).map(function(a) { return { name: a.name || '', address: a.email || '' }; }); };
    const ids = function(list) { return (list || []).map(function(id) { return '<' + id + '>'; }); };
    const keyword = function(flag) {
        const text = String(flag).replace(/^[\\$]/, '');
        return /^(seen|answered|flagged|draft)$/i.test(text) ? '$' + text.toLowerCase() : String(flag);
    };

    // An Email object, named as the rest of this module names things.
    function summary(e) {
        return {
            id: e.id, threadId: e.threadId, blobId: e.blobId, folders: Object.keys(e.mailboxIds || {}), flags: Object.keys(e.keywords || {}),
            size: e.size, received: e.receivedAt ? new Date(e.receivedAt) : null, date: e.sentAt ? new Date(e.sentAt) : null,
            messageId: ids(e.messageId)[0] || '', inReplyTo: ids(e.inReplyTo), references: ids(e.references), from: addresses(e.from)[0] || null,
            to: addresses(e.to), cc: addresses(e.cc), bcc: addresses(e.bcc), replyTo: addresses(e.replyTo), subject: e.subject || '',
            preview: e.preview || '', hasAttachment: !!e.hasAttachment
        };
    }

    class JmapClient {
        // { url (of the session) or host, auth, accountId, allowInsecure, trust }
        constructor(options) {
            const o = options || {};
            if (!o.url && !o.host) throw kit.error(TypeError, 'ERR_MAIL_HOST', 'the server\'s `url` or `host` is missing');
            this.url = o.url || 'https://' + o.host + '/.well-known/jmap';
            this.http = new kit.HttpSession(Object.assign({}, o, { url: this.url }));
            this.accountId = o.accountId || '';
            this.session = null;
        }

        async connect() {
            const r = await this.http.ask('GET', this.url, { headers: { accept: 'application/json' } });
            const session = JSON.parse(r.text);
            if (!session || typeof session.apiUrl !== 'string') throw kit.error(Error, 'ERR_JMAP', r.url + ' is no JMAP session');
            for (const name of ['apiUrl', 'downloadUrl', 'uploadUrl']) {
                // (Templates: their braces are to stay as they are.)
                const u = session[name];
                if (typeof u === 'string' && !/^https?:/i.test(u)) session[name] = new URL(r.url).origin + (u[0] === '/' ? '' : '/') + u;
                // (The server one signed in to says where its own parts are.)
                if (typeof u === 'string') this.http.admit(session[name].replace(/[{?].*$/, ''));
            }
            this.session = session;
            this.accountId = this.accountId || (session.primaryAccounts || {})[MAIL] || Object.keys(session.accounts || {})[0] || '';
            return this;
        }

        // Runs method calls ([name, arguments, id], accountId filled in) and
        // answers their results' arguments in order; throws the first error.
        async call(calls, using) {
            if (!this.session) await this.connect();
            const self = this;
            const body = {
                using: using || [CORE, MAIL],
                methodCalls: calls.map(function(c, i) { return [c[0], Object.assign({ accountId: self.accountId }, c[1]), c[2] || 'c' + i]; })
            };
            const r = await this.http.ask('POST', this.session.apiUrl, {
                headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body)
            });
            return (JSON.parse(r.text).methodResponses || []).map(function(m) {
                if (m[0] === 'error') throw kit.error(Error, 'ERR_JMAP', 'JMAP: ' + (m[1].description || m[1].type), { type: m[1].type });
                return m[1];
            });
        }

        async _set(type, args, using) {
            const [r] = await this.call([[type + '/set', args]], using);
            for (const kind of ['notCreated', 'notUpdated', 'notDestroyed']) {
                const failed = Object.keys(r[kind] || {});
                if (failed.length) {
                    const e = r[kind][failed[0]];
                    throw kit.error(Error, 'ERR_JMAP', 'JMAP ' + type + ': ' + (e.description || e.type), { type: e.type, failed: failed });
                }
            }
            return r;
        }

        // [{ id, name, role, parentId, total, unread }]
        async folders() {
            const [r] = await this.call([['Mailbox/get', { ids: null }]]);
            return r.list.map(function(m) {
                return { id: m.id, name: m.name, role: m.role || '', parentId: m.parentId || null, total: m.totalEmails, unread: m.unreadEmails };
            });
        }

        // The messages that match a JMAP filter ({ inMailbox, from, text, after,
        // hasKeyword, ... }), newest first: { messages, total, state }.
        async query(filter, options) {
            const o = options || {};
            const [found, got] = await this.call([
                ['Email/query', { filter: filter || null, sort: o.sort || [{ property: 'receivedAt', isAscending: false }], position: o.position || 0,
                                  limit: o.limit || 50, collapseThreads: !!o.collapseThreads, calculateTotal: true }, 'q'],
                ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: PROPERTIES }, 'g']
            ]);
            const byId = new Map(got.list.map(function(e) { return [e.id, summary(e)]; }));
            return { messages: found.ids.map(function(id) { return byId.get(id); }).filter(Boolean), total: found.total, state: got.state };
        }

        async get(list) {
            const [r] = await this.call([['Email/get', { ids: [].concat(list), properties: PROPERTIES }]]);
            return r.list.map(summary);
        }

        async download(blobId, type) {
            if (!this.session) await this.connect();
            const values = { accountId: this.accountId, blobId: blobId, type: type || 'application/octet-stream', name: 'message' };
            const url = this.session.downloadUrl.replace(/\{(\w+)\}/g, function(whole, name) { return encodeURIComponent(values[name] || ''); });
            return (await this.http.ask('GET', url)).bytes;
        }

        // One message whole, parsed, with its `id` and `flags`.
        async message(id) {
            const [e] = await this.get(id);
            if (!e) return null;
            return Object.assign(kit.parseMessage(await this.download(e.blobId, 'message/rfc822')), { id: e.id, flags: e.flags });
        }

        // What came, changed and went since `state`: { created, updated,
        // destroyed, state }. Without one, only the state there is now.
        async changes(state) {
            const out = { created: [], updated: [], destroyed: [], state: state };
            if (!state) {
                const [r] = await this.call([['Email/get', { ids: [], properties: ['id'] }]]);
                out.state = r.state;
                return out;
            }
            for (let more = true; more;) {
                const [r] = await this.call([['Email/changes', { sinceState: out.state }]]);
                for (const kind of ['created', 'updated', 'destroyed']) out[kind].push.apply(out[kind], r[kind] || []);
                more = !!r.hasMoreChanges && r.newState !== out.state;
                out.state = r.newState;
            }
            return out;
        }

        async _update(list, patch) {
            const update = {};
            for (const id of [].concat(list)) update[id] = patch;
            await this._set('Email', { update: update });
        }

        async setFlags(list, change) {
            const patch = {};
            const escape = function(k) { return k.replace(/~/g, '~0').replace(/\//g, '~1'); };
            for (const f of [].concat(change.add || [])) patch['keywords/' + escape(keyword(f))] = true;
            for (const f of [].concat(change.remove || [])) patch['keywords/' + escape(keyword(f))] = null;
            await this._update(list, patch);
        }

        // Into the folder with that id, and out of every other.
        async move(list, folderId) { await this._update(list, { mailboxIds: { [folderId]: true } }); }
        async remove(list) { await this._set('Email', { destroy: [].concat(list) }); }

        async upload(data, type) {
            if (!this.session) await this.connect();
            const url = this.session.uploadUrl.replace(/\{accountId\}/g, encodeURIComponent(this.accountId));
            const r = await this.http.ask('POST', url, { headers: { 'content-type': type || 'application/octet-stream' }, body: kit.bytesOf(data, 'upload: the data') });
            return JSON.parse(r.text).blobId;
        }

        // Puts a message into a folder; answers its id.
        async append(folderId, message, options) {
            const flags = {};
            for (const f of [].concat(options && options.flags || [])) flags[keyword(f)] = true;
            const blobId = await this.upload(message.bytes || message.source || message, 'message/rfc822');
            const [r] = await this.call([['Email/import', { emails: { m: { blobId: blobId, mailboxIds: { [folderId]: true }, keywords: flags } } }]]);
            const made = r.created && r.created.m, refused = r.notCreated && r.notCreated.m;
            if (made) return made.id;
            // (The same message is there already: that is the one.)
            if (refused && refused.type === 'alreadyExists') return refused.existingId;
            throw kit.error(Error, 'ERR_JMAP', 'JMAP Email/import: ' + (refused ? refused.description || refused.type : 'refused'));
        }

        // Sends what mail.build gives, and keeps it in the folder for sent
        // mail: { id, submissionId }.
        async send(message, options) {
            const o = options || {}, envelope = o.envelope || message.envelope;
            if (!envelope || !envelope.to || !envelope.to.length) throw kit.error(TypeError, 'ERR_MAIL_ENVELOPE', 'send: nobody to send to');
            const from = kit.wireAddress(envelope.from);
            const using = [CORE, MAIL, SUBMISSION];
            const [identities] = await this.call([['Identity/get', { ids: null }]], using);
            const domain = from.slice(from.lastIndexOf('@')).toLowerCase();
            const identity = o.identityId ? { id: o.identityId } :
                identities.list.find(function(i) { return i.email.toLowerCase() === from.toLowerCase(); }) ||
                identities.list.find(function(i) { return i.email.toLowerCase() === '*' + domain; });
            if (!identity) throw kit.error(Error, 'ERR_JMAP', 'send: this account may not send as ' + from);
            const folders = await this.folders();
            const folder = o.folderId || (folders.find(function(f) { return f.role === 'sent'; }) || folders.find(function(f) { return f.role === 'drafts'; }) || {}).id;
            if (!folder) throw kit.error(Error, 'ERR_JMAP', 'send: no folder for sent mail: give options.folderId');
            const id = await this.append(folder, message, { flags: ['seen'] });
            const r = await this._set('EmailSubmission', { create: { s: {
                identityId: identity.id, emailId: id,
                envelope: { mailFrom: { email: from }, rcptTo: envelope.to.map(function(a) { return { email: kit.wireAddress(a.address || a) }; }) }
            } } }, using);
            return { id: id, submissionId: r.created.s.id };
        }
    }

    kit.mail.JmapClient = JmapClient;
})();
