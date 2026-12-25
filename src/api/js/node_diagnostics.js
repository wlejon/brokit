// Node's `diagnostics_channel`.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var channels = new Map();

    function report(err) {
        node.tick(function() {
            if (!globalThis.process.emit('uncaughtException', err, 'uncaughtException')) throw err;
        });
    }

    class Channel {
        constructor(name) {
            this.name = name;
            this._subscribers = [];
            this._stores = new Map();
        }
        get hasSubscribers() { return this._subscribers.length > 0 || this._stores.size > 0; }
        subscribe(fn) {
            node.needFunction('subscription', fn);
            this._subscribers = this._subscribers.concat([fn]);
        }
        unsubscribe(fn) {
            var at = this._subscribers.indexOf(fn);
            if (at < 0) return false;
            this._subscribers = this._subscribers.filter(function(s, i) { return i !== at; });
            return true;
        }
        publish(message) {
            var list = this._subscribers;
            for (var i = 0; i < list.length; i++) {
                try { list[i](message, this.name); } catch (err) { report(err); }
            }
        }
        bindStore(store, transform) { this._stores.set(store, transform); }
        unbindStore(store) { return this._stores.delete(store); }
        runStores(message, fn, self) {
            var channel = this, args = Array.prototype.slice.call(arguments, 3);
            var run = function() {
                channel.publish(message);
                return fn.apply(self, args);
            };
            this._stores.forEach(function(transform, store) {
                var next = run;
                run = function() {
                    var value = message;
                    try { if (transform) value = transform(message); } catch (err) { report(err); return next(); }
                    return store.run(value, next);
                };
            });
            return run();
        }
    }

    function channel(name) {
        if (typeof name !== 'string' && typeof name !== 'symbol') throw node.badArg('channel', 'one of type string or symbol', name);
        if (!channels.has(name)) channels.set(name, new Channel(name));
        return channels.get(name);
    }

    var events = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'];

    class TracingChannel {
        constructor(names) {
            var self = this;
            events.forEach(function(event) {
                self[event] = typeof names === 'string' ? channel('tracing:' + names + ':' + event) : names[event];
            });
        }
        get hasSubscribers() {
            var self = this;
            return events.some(function(event) { return self[event].hasSubscribers; });
        }
        subscribe(handlers) {
            var self = this;
            events.forEach(function(event) { if (handlers[event]) self[event].subscribe(handlers[event]); });
        }
        unsubscribe(handlers) {
            var self = this, all = true;
            events.forEach(function(event) { if (handlers[event] && !self[event].unsubscribe(handlers[event])) all = false; });
            return all;
        }
        traceSync(fn, context, self) {
            var t = this, args = Array.prototype.slice.call(arguments, 3);
            context = context || {};
            return t.start.runStores(context, function() {
                try {
                    var result = fn.apply(self, args);
                    context.result = result;
                    return result;
                } catch (err) {
                    context.error = err;
                    t.error.publish(context);
                    throw err;
                } finally {
                    t.end.publish(context);
                }
            });
        }
        tracePromise(fn, context, self) {
            var t = this, args = Array.prototype.slice.call(arguments, 3);
            context = context || {};
            function settle(name, value) {
                context[name] = value;
                if (name === 'error') t.error.publish(context);
                t.asyncStart.publish(context);
                t.asyncEnd.publish(context);
            }
            return t.start.runStores(context, function() {
                try {
                    var p = Promise.resolve(fn.apply(self, args));
                    return p.then(function(v) { settle('result', v); return v; }, function(err) { settle('error', err); throw err; });
                } catch (err) {
                    context.error = err;
                    t.error.publish(context);
                    throw err;
                } finally {
                    t.end.publish(context);
                }
            });
        }
        traceCallback(fn, position, context, self) {
            var t = this, args = Array.prototype.slice.call(arguments, 4);
            context = context || {};
            var at = position === undefined ? args.length - 1 : position < 0 ? args.length + position : position;
            var callback = args[at];
            node.needFunction('callback', callback);
            args[at] = function(err, result) {
                if (err) { context.error = err; t.error.publish(context); }
                else context.result = result;
                var cb = this, given = arguments;
                return t.asyncStart.runStores(context, function() {
                    try { return callback.apply(cb, given); } finally { t.asyncEnd.publish(context); }
                });
            };
            return t.start.runStores(context, function() {
                try {
                    return fn.apply(self, args);
                } catch (err) {
                    context.error = err;
                    t.error.publish(context);
                    throw err;
                } finally {
                    t.end.publish(context);
                }
            });
        }
    }

    globalThis.__brokit_modules['diagnostics_channel'] = {
        channel: channel,
        hasSubscribers: function(name) { return channels.has(name) && channels.get(name).hasSubscribers; },
        subscribe: function(name, fn) { channel(name).subscribe(fn); },
        unsubscribe: function(name, fn) { return channel(name).unsubscribe(fn); },
        tracingChannel: function(names) { return new TracingChannel(names); },
        Channel: Channel
    };
})();
