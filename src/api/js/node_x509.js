// crypto.X509Certificate: reading a certificate. What it says is read from its
// DER here; whether a signature is good is the platform's library's to say
// (crypto_keys.cpp), for RSA with PKCS#1 v1.5, ECDSA and Ed25519.
//
// verify() checks one signature by one key. It does not check a chain, dates
// or revocation: TLS does, for the connections it makes.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var crypto = node('crypto');
    var Buffer = globalThis.Buffer;
    var toBytes = crypto.__bytes.toBytes, encodeOut = crypto.__bytes.encodeOut;
    var keys = crypto.__keys;
    var children = keys.children, oid = keys.oid;

    var NAMES = {
        '2.5.4.3': 'CN', '2.5.4.4': 'SN', '2.5.4.5': 'serialNumber', '2.5.4.6': 'C', '2.5.4.7': 'L', '2.5.4.8': 'ST',
        '2.5.4.9': 'street', '2.5.4.10': 'O', '2.5.4.11': 'OU', '2.5.4.12': 'title', '2.5.4.15': 'businessCategory',
        '2.5.4.17': 'postalCode', '2.5.4.42': 'GN', '2.5.4.97': 'organizationIdentifier',
        '1.2.840.113549.1.9.1': 'emailAddress', '0.9.2342.19200300.100.1.1': 'UID', '0.9.2342.19200300.100.1.25': 'DC',
        '1.3.6.1.4.1.311.60.2.1.1': 'jurisdictionL', '1.3.6.1.4.1.311.60.2.1.2': 'jurisdictionST',
        '1.3.6.1.4.1.311.60.2.1.3': 'jurisdictionC'
    };
    // The hash of a signature algorithm: null where the message itself is signed.
    var SIGNATURES = {
        '1.2.840.113549.1.1.5': ['rsa', 'sha1', 'sha1WithRSAEncryption'],
        '1.2.840.113549.1.1.11': ['rsa', 'sha256', 'sha256WithRSAEncryption'],
        '1.2.840.113549.1.1.12': ['rsa', 'sha384', 'sha384WithRSAEncryption'],
        '1.2.840.113549.1.1.13': ['rsa', 'sha512', 'sha512WithRSAEncryption'],
        '1.2.840.10045.4.1': ['ec', 'sha1', 'ecdsa-with-SHA1'],
        '1.2.840.10045.4.3.2': ['ec', 'sha256', 'ecdsa-with-SHA256'],
        '1.2.840.10045.4.3.3': ['ec', 'sha384', 'ecdsa-with-SHA384'],
        '1.2.840.10045.4.3.4': ['ec', 'sha512', 'ecdsa-with-SHA512'],
        '1.3.101.112': ['ed25519', null, 'ED25519']
    };
    var ACCESS = { '1.3.6.1.5.5.7.48.1': 'OCSP', '1.3.6.1.5.5.7.48.2': 'CA Issuers' };
    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    function malformed() { return keys.unreadable('not an X.509 certificate'); }
    function kids(e, tag) {
        if (!e || e.tag !== tag) throw malformed();
        return children(e);
    }

    function textOf(e) {
        var b = Buffer.from(e.body), s = '';
        if (e.tag === 0x0c) return b.toString('utf8');
        if (e.tag !== 0x1e) return b.toString('latin1');
        for (var i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] << 8 | b[i + 1]);
        return s;
    }

    // A name as [['CN', 'example.org'], ...], in the certificate's order.
    function nameOf(e) {
        var out = [];
        kids(e, 0x30).forEach(function(set) {
            kids(set, 0x31).forEach(function(pair) {
                var two = kids(pair, 0x30), id = oid(two[0].body);
                out.push([NAMES[id] || id, textOf(two[1])]);
            });
        });
        return out;
    }
    // One "CN=..." a line. A character that could be taken for the form's own
    // is escaped, so a name cannot pass for two.
    function nameText(name) {
        if (!name.length) return undefined;
        return name.map(function(pair) {
            return pair[0] + '=' + pair[1].replace(/[\\,+"<>;]/g, '\\$&').replace(/[\x00-\x1f\x7f]/g, function(c) {
                return '\\' + (c.charCodeAt(0) < 16 ? '0' : '') + c.charCodeAt(0).toString(16).toUpperCase();
            });
        }).join('\n');
    }
    function nameObject(name) {
        var out = Object.create(null);
        name.forEach(function(pair) {
            out[pair[0]] = pair[0] in out ? [].concat(out[pair[0]], pair[1]) : pair[1];
        });
        return out;
    }

    function timeOf(e) {
        var s = e ? textOf(e) : '', m = /^(\d{2}|\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s);
        if (!m || (e.tag === 0x17) !== (m[1].length === 2) || (e.tag !== 0x17 && e.tag !== 0x18)) throw malformed();
        var year = Number(m[1]);
        if (e.tag === 0x17) year += year < 50 ? 2000 : 1900;
        var date = new Date(0);
        date.setUTCFullYear(year, m[2] - 1, Number(m[3]));
        date.setUTCHours(Number(m[4]), Number(m[5]), Number(m[6] || 0));
        return date;
    }
    // "Sep  3 21:40:37 2022 GMT"
    function timeText(date) {
        function two(n) { return (n < 10 ? '0' : '') + n; }
        var day = date.getUTCDate();
        return MONTHS[date.getUTCMonth()] + ' ' + (day < 10 ? ' ' : '') + day + ' ' + two(date.getUTCHours()) + ':' +
            two(date.getUTCMinutes()) + ':' + two(date.getUTCSeconds()) + ' ' + date.getUTCFullYear() + ' GMT';
    }

    function addressOf(b) {
        if (b.length === 4) return Array.prototype.join.call(b, '.');
        if (b.length !== 16) return '<invalid>';
        var out = [];
        for (var i = 0; i < 16; i += 2) out.push((b[i] << 8 | b[i + 1]).toString(16).toUpperCase());
        return out.join(':');
    }
    // An address as its bytes, whichever way it is written.
    function addressBytes(text) {
        if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
            var four = text.split('.').map(Number);
            return four.every(function(n) { return n < 256; }) ? four : null;
        }
        if (!/^[0-9a-f:.]+$/i.test(text) || text.indexOf(':') < 0) return null;
        var halves = text.split('::');
        if (halves.length > 2) return null;
        var parts = halves.map(function(half) {
            var bytes = [];
            if (half) half.split(':').forEach(function(group) {
                if (group.indexOf('.') >= 0) bytes = bytes.concat(addressBytes(group) || [NaN]);
                else bytes.push(group.length > 0 && group.length < 5 ? parseInt(group, 16) >> 8 : NaN, parseInt(group, 16) & 255);
            });
            return bytes;
        });
        var gap = 16 - parts[0].length - (parts[1] ? parts[1].length : 0);
        if (parts.length === 1 ? gap !== 0 : gap < 2) return null;
        while (parts.length === 2 && gap-- > 0) parts[0].push(0);
        var all = parts[0].concat(parts[1] || []);
        return all.length === 16 && all.every(function(n) { return n === n; }) ? all : null;
    }

    // GeneralNames as [['DNS', 'example.org'], ...]; an address keeps its bytes.
    function generalNames(list) {
        return list.map(function(e) {
            switch (e.tag) {
            case 0x81: return ['email', textOf(e)];
            case 0x82: return ['DNS', textOf(e)];
            case 0x86: return ['URI', textOf(e)];
            case 0x87: return ['IP Address', addressOf(e.body), Array.from(e.body)];
            case 0x88: return ['Registered ID', oid(e.body)];
            case 0xa4: return ['DirName', (nameText(nameOf(children(e)[0])) || '').replace(/\n/g, '/')];
            default: return ['othername', '<unsupported>'];
            }
        });
    }
    // "DNS:example.org, IP Address:..."; a name with a character that could be
    // taken for the list's own is in quotes.
    function generalText(names) {
        return names.map(function(pair) {
            return pair[0] + ':' + (/[,"\\'\x00-\x1f\x7f]/.test(pair[1]) ? JSON.stringify(pair[1]) : pair[1]);
        }).join(', ');
    }

    function read(der) {
        var top = keys.element(der, 0, der.length);
        var parts = kids(top, 0x30), tbs = kids(parts[0], 0x30);
        if (top.end !== der.length || parts.length !== 3 || parts[2].tag !== 0x03) throw malformed();
        var at = tbs[0] && tbs[0].tag === 0xa0 ? 1 : 0;
        if (tbs.length < at + 6 || tbs[at].tag !== 0x02) throw malformed();
        var dates = kids(tbs[at + 3], 0x30);
        var cert = {
            raw: Buffer.from(der), tbs: parts[0].raw, signedWith: oid(kids(parts[1], 0x30)[0].body), signature: parts[2].body.subarray(1),
            serial: encodeOut(tbs[at].body, 'hex').toUpperCase().replace(/^(00)+(?=.)/, ''),
            issuer: nameOf(tbs[at + 2]), issuerRaw: tbs[at + 2].raw, from: timeOf(dates[0]), to: timeOf(dates[1]),
            subject: nameOf(tbs[at + 4]), subjectRaw: tbs[at + 4].raw, spki: tbs[at + 5].raw,
            ca: false, alt: null, uses: undefined, access: null, bits: null, keyId: null, issuerKeyId: null
        };
        tbs.slice(at + 6).forEach(function(e) {
            if (e.tag !== 0xa3) return;
            kids(children(e)[0], 0x30).forEach(function(extension) {
                var fields = kids(extension, 0x30), body = fields[fields.length - 1].body;
                var id = oid(fields[0].body);
                if (!/^(2\.5\.29\.(14|15|17|19|35|37)|1\.3\.6\.1\.5\.5\.7\.1\.1)$/.test(id)) return;
                var value = keys.element(body, 0, body.length);
                if (id === '2.5.29.14') cert.keyId = encodeOut(value.body, 'hex');
                else if (id === '2.5.29.15') cert.bits = value.body;
                else if (id === '2.5.29.17') cert.alt = generalNames(kids(value, 0x30));
                else if (id === '2.5.29.19') cert.ca = kids(value, 0x30).some(function(c) { return c.tag === 0x01 && c.body[0] !== 0; });
                else if (id === '2.5.29.35') {
                    kids(value, 0x30).forEach(function(c) { if (c.tag === 0x80) cert.issuerKeyId = encodeOut(c.body, 'hex'); });
                } else if (id === '2.5.29.37') cert.uses = kids(value, 0x30).map(function(c) { return oid(c.body); });
                else {
                    cert.access = kids(value, 0x30).map(function(c) {
                        var two = kids(c, 0x30), method = oid(two[0].body), where = generalNames([two[1]])[0];
                        return [ACCESS[method] || method, where[0], where[1]];
                    });
                }
            });
        });
        return cert;
    }

    function X509Certificate(data) {
        if (!(this instanceof X509Certificate)) throw new TypeError("Class constructor X509Certificate cannot be invoked without 'new'");
        if (typeof data !== 'string' && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)) {
            throw node.badArg('buffer', 'of type string or an instance of Buffer, TypedArray, or DataView', data);
        }
        var bytes = Buffer.from(toBytes(data, undefined, 'buffer'));
        if (bytes[0] !== 0x30) {
            var block = keys.pemBlock(bytes.toString('latin1'), function(label) {
                return label === 'CERTIFICATE' || label === 'X509 CERTIFICATE' || label === 'TRUSTED CERTIFICATE';
            });
            if (!block) throw malformed();
            bytes = Buffer.from(block.der);
        }
        Object.defineProperty(this, '_cert', { value: read(bytes) });
    }

    function fingerprint(cert, hash) {
        return crypto.createHash(hash).update(cert.raw).digest('hex').toUpperCase().match(/../g).join(':');
    }

    var getters = {
        raw: function(c) { return Buffer.from(c.raw); },
        subject: function(c) { return nameText(c.subject); },
        issuer: function(c) { return nameText(c.issuer); },
        subjectAltName: function(c) { return c.alt ? generalText(c.alt) : undefined; },
        infoAccess: function(c) {
            return c.access ? c.access.map(function(a) { return a[0] + ' - ' + generalText([[a[1], a[2]]]); }).join('\n') + '\n' : undefined;
        },
        validFrom: function(c) { return timeText(c.from); },
        validTo: function(c) { return timeText(c.to); },
        validFromDate: function(c) { return new Date(c.from.getTime()); },
        validToDate: function(c) { return new Date(c.to.getTime()); },
        serialNumber: function(c) { return c.serial; },
        fingerprint: function(c) { return fingerprint(c, 'sha1'); },
        fingerprint256: function(c) { return fingerprint(c, 'sha256'); },
        fingerprint512: function(c) { return fingerprint(c, 'sha512'); },
        keyUsage: function(c) { return c.uses ? c.uses.slice() : undefined; },
        ca: function(c) { return c.ca; },
        signatureAlgorithmOid: function(c) { return c.signedWith; },
        signatureAlgorithm: function(c) { return SIGNATURES[c.signedWith] ? SIGNATURES[c.signedWith][2] : undefined; },
        publicKey: function(c) { return keys.publicFromSpki(c.spki); },
        issuerCertificate: function() { return undefined; }
    };
    Object.keys(getters).forEach(function(name) {
        Object.defineProperty(X509Certificate.prototype, name, {
            get: function() { return getters[name](this._cert); }, enumerable: true, configurable: true
        });
    });
    Object.defineProperty(X509Certificate.prototype, Symbol.toStringTag, { value: 'X509Certificate', configurable: true });

    // ── Whose it is ──────────────────────────────────────────────────────────

    function subjectValues(cert, kind) {
        return cert.subject.filter(function(pair) { return pair[0] === kind; }).map(function(pair) { return pair[1]; });
    }
    function needText(name, value) {
        if (typeof value !== 'string') throw node.badArg(name, 'of type string', value);
    }
    // Whether the subject is looked at when the certificate has `names` of the
    // kind asked about in its subjectAltName, or none.
    function useSubject(options, names) {
        var subject = options && options.subject || 'default';
        if (subject !== 'default' && subject !== 'always' && subject !== 'never') throw node.badValue('options.subject', 'is invalid', subject);
        return subject === 'always' || (subject === 'default' && !names.length);
    }

    function hostMatches(host, pattern, options) {
        host = host.toLowerCase();
        pattern = pattern.toLowerCase();
        if (host === pattern) return true;
        if (options && options.wildcards === false) return false;
        // A whole first label, for one label, of a name of at least three.
        if (pattern.slice(0, 2) !== '*.' || pattern.indexOf('.', 2) < 0 || pattern.indexOf('*', 1) >= 0) return false;
        var dot = host.indexOf('.');
        return dot > 0 && host.slice(dot) === pattern.slice(1);
    }

    X509Certificate.prototype.checkHost = function(name, options) {
        needText('name', name);
        var names = (this._cert.alt || []).filter(function(n) { return n[0] === 'DNS'; }).map(function(n) { return n[1]; });
        if (useSubject(options, names)) names = names.concat(subjectValues(this._cert, 'CN'));
        return names.filter(function(n) { return hostMatches(name, n, options); })[0];
    };
    X509Certificate.prototype.checkEmail = function(email, options) {
        needText('email', email);
        var names = (this._cert.alt || []).filter(function(n) { return n[0] === 'email'; }).map(function(n) { return n[1]; });
        if (useSubject(options, names)) names = names.concat(subjectValues(this._cert, 'emailAddress'));
        // (What is after the @ is a host's name, in any case.)
        function plain(s) {
            var at = s.lastIndexOf('@');
            return s.slice(0, at + 1) + s.slice(at + 1).toLowerCase();
        }
        return names.some(function(n) { return plain(n) === plain(email); }) ? email : undefined;
    };
    X509Certificate.prototype.checkIP = function(ip) {
        needText('ip', ip);
        var bytes = addressBytes(ip);
        return bytes && (this._cert.alt || []).some(function(n) { return n[2] && n[2].join() === bytes.join(); }) ? ip : undefined;
    };

    // Whether `other` is what this says issued it: the names and key ids, not
    // the signature.
    X509Certificate.prototype.checkIssued = function(other) {
        if (!(other instanceof X509Certificate)) throw node.badArg('otherCert', 'an instance of X509Certificate', other);
        var mine = this._cert, issuer = other._cert;
        if (!Buffer.from(mine.issuerRaw).equals(Buffer.from(issuer.subjectRaw))) return false;
        if (mine.issuerKeyId && issuer.keyId && mine.issuerKeyId !== issuer.keyId) return false;
        // (keyCertSign, where it says what its key is for at all.)
        return !issuer.bits || !!(issuer.bits[1] & 0x04);
    };
    function needKey(name, key, type) {
        if (!keys.isKey(key)) throw node.badArg(name, 'an instance of KeyObject', key);
        if (key.type !== type) throw node.badValue(name, 'must be a ' + type + ' key', key.type);
    }
    X509Certificate.prototype.checkPrivateKey = function(key) {
        needKey('pkey', key, 'private');
        return crypto.createPublicKey(key).equals(this.publicKey);
    };
    X509Certificate.prototype.verify = function(key) {
        needKey('pkey', key, 'public');
        var how = SIGNATURES[this._cert.signedWith];
        if (!how) {
            throw new globalThis.DOMException('Certificates signed with ' + this._cert.signedWith + ' cannot be verified', 'NotSupportedError');
        }
        return key.asymmetricKeyType === how[0] && crypto.verify(how[1], this._cert.tbs, key, this._cert.signature);
    };

    // ── As text and as an object ─────────────────────────────────────────────

    X509Certificate.prototype.toString = function() { return keys.pemOf('CERTIFICATE', this._cert.raw); };
    X509Certificate.prototype.toJSON = X509Certificate.prototype.toString;
    X509Certificate.prototype.toLegacyObject = function() {
        var c = this._cert, access;
        if (c.access) {
            access = Object.create(null);
            c.access.forEach(function(a) {
                var name = a[0] + ' - ' + a[1];
                (access[name] = access[name] || []).push(a[2]);
            });
        }
        return {
            subject: nameObject(c.subject), issuer: nameObject(c.issuer), subjectaltname: this.subjectAltName, infoAccess: access,
            ca: c.ca, valid_from: this.validFrom, valid_to: this.validTo, fingerprint: this.fingerprint,
            fingerprint256: this.fingerprint256, fingerprint512: this.fingerprint512, ext_key_usage: this.keyUsage,
            serialNumber: c.serial, raw: this.raw, pubkey: Buffer.from(c.spki)
        };
    };

    Object.defineProperty(crypto, 'X509Certificate', { value: X509Certificate, writable: true, configurable: true, enumerable: true });
})();
