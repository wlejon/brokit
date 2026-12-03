// Test: Event, CustomEvent, EventTarget

// --- Event ---
assert(typeof Event === 'function', 'Event exists');

var e = new Event('click');
assertEqual(e.type, 'click', 'Event type');
assertEqual(e.bubbles, false, 'Event bubbles default');
assertEqual(e.cancelable, false, 'Event cancelable default');
assertEqual(e.defaultPrevented, false, 'Event defaultPrevented default');
assert(typeof e.timeStamp === 'number', 'Event timeStamp');

var e2 = new Event('submit', { bubbles: true, cancelable: true });
assert(e2.bubbles, 'Event bubbles option');
assert(e2.cancelable, 'Event cancelable option');
e2.preventDefault();
assert(e2.defaultPrevented, 'preventDefault works');

// stopPropagation / stopImmediatePropagation
// At one target, stopPropagation leaves the target's other listeners to run
// and stopImmediatePropagation does not.
var tStop = new EventTarget();
var stopRan = [];
tStop.addEventListener('p', function(ev) { stopRan.push('p1'); ev.stopPropagation(); });
tStop.addEventListener('p', function() { stopRan.push('p2'); });
tStop.addEventListener('i', function(ev) { stopRan.push('i1'); ev.stopImmediatePropagation(); });
tStop.addEventListener('i', function() { stopRan.push('i2'); });
tStop.dispatchEvent(new Event('p'));
tStop.dispatchEvent(new Event('i'));
assertEqual(stopRan.join(','), 'p1,p2,i1', 'stopPropagation / stopImmediatePropagation');

// --- CustomEvent ---
assert(typeof CustomEvent === 'function', 'CustomEvent exists');

var ce = new CustomEvent('myevent', { detail: { foo: 42 } });
assertEqual(ce.type, 'myevent', 'CustomEvent type');
assertEqual(ce.detail.foo, 42, 'CustomEvent detail');
assert(ce instanceof Event, 'CustomEvent instanceof Event');

var ce2 = new CustomEvent('bare');
assertEqual(ce2.detail, null, 'CustomEvent default detail is null');

// --- EventTarget ---
assert(typeof EventTarget === 'function', 'EventTarget exists');

var target = new EventTarget();

// addEventListener + dispatchEvent
var called = false;
target.addEventListener('test', function(e) {
    called = true;
    assertEqual(e.type, 'test', 'event type in listener');
    assertEqual(e.target, target, 'event.target is target');
});
target.dispatchEvent(new Event('test'));
assert(called, 'listener called');

// Multiple listeners
var count = 0;
target.addEventListener('multi', function() { count++; });
target.addEventListener('multi', function() { count++; });
target.dispatchEvent(new Event('multi'));
assertEqual(count, 2, 'multiple listeners called');

// removeEventListener
var handler = function() { count += 10; };
target.addEventListener('rm', handler);
target.removeEventListener('rm', handler);
target.dispatchEvent(new Event('rm'));
assertEqual(count, 2, 'removed listener not called');

// once option
var onceCount = 0;
target.addEventListener('once', function() { onceCount++; }, { once: true });
target.dispatchEvent(new Event('once'));
target.dispatchEvent(new Event('once'));
assertEqual(onceCount, 1, 'once listener called only once');

// Deduplication
var dedup = 0;
var dedupFn = function() { dedup++; };
target.addEventListener('dedup', dedupFn);
target.addEventListener('dedup', dedupFn); // should be ignored
target.dispatchEvent(new Event('dedup'));
assertEqual(dedup, 1, 'duplicate listener ignored');

// handleEvent interface
var objListener = { handleEvent: function(e) { this.called = true; } };
target.addEventListener('obj', objListener);
target.dispatchEvent(new Event('obj'));
assert(objListener.called, 'handleEvent called');

// stopImmediatePropagation prevents subsequent listeners
var order = [];
var t2 = new EventTarget();
t2.addEventListener('stop', function(e) { order.push(1); e.stopImmediatePropagation(); });
t2.addEventListener('stop', function() { order.push(2); });
t2.dispatchEvent(new Event('stop'));
assertEqual(order.length, 1, 'stopImmediate prevents second listener');
assertEqual(order[0], 1, 'first listener ran');

// dispatchEvent returns based on defaultPrevented
var t3 = new EventTarget();
t3.addEventListener('cancel', function(e) { e.preventDefault(); });
var result = t3.dispatchEvent(new Event('cancel', { cancelable: true }));
assertEqual(result, false, 'dispatchEvent returns false when defaultPrevented');

var result2 = t3.dispatchEvent(new Event('nocancal'));
assertEqual(result2, true, 'dispatchEvent returns true when not prevented');

// No listeners for event type
var t4 = new EventTarget();
var result3 = t4.dispatchEvent(new Event('missing'));
assertEqual(result3, true, 'dispatchEvent with no listeners returns true');

// CustomEvent with EventTarget
var t5 = new EventTarget();
var detailReceived;
t5.addEventListener('custom', function(e) { detailReceived = e.detail; });
t5.dispatchEvent(new CustomEvent('custom', { detail: 'hello' }));
assertEqual(detailReceived, 'hello', 'CustomEvent detail via EventTarget');

// ── options.signal (AbortSignal) ──────────────────────────────────────────
var ac1 = new AbortController();
ac1.abort();
var signalCount1 = 0;
var tSig1 = new EventTarget();
tSig1.addEventListener('sig', function() { signalCount1++; }, { signal: ac1.signal });
tSig1.dispatchEvent(new Event('sig'));
assertEqual(signalCount1, 0, 'listener with already aborted signal is not added');

var ac2 = new AbortController();
var signalCount2 = 0;
var tSig2 = new EventTarget();
tSig2.addEventListener('sig', function() { signalCount2++; }, { signal: ac2.signal });
tSig2.dispatchEvent(new Event('sig'));
assertEqual(signalCount2, 1, 'listener ran before signal abort');
ac2.abort();
tSig2.dispatchEvent(new Event('sig'));
assertEqual(signalCount2, 1, 'listener removed after signal abort');

var ac3 = new AbortController();
var tSig3 = new EventTarget();
var fn3 = function() {};
tSig3.addEventListener('sig', fn3, { signal: ac3.signal });
tSig3.removeEventListener('sig', fn3);

// ── Exception isolation in dispatchEvent ─────────────────────────────────
var tExc = new EventTarget();
var listener2Ran = false;
tExc.addEventListener('test-err', function() {
    throw new Error('Listener 1 failed deliberately');
});
tExc.addEventListener('test-err', function() {
    listener2Ran = true;
});
tExc.dispatchEvent(new Event('test-err'));
assert(listener2Ran, 'remaining listener ran despite earlier listener throwing');


// A subclass (brokit's XMLHttpRequest and EventSource are ones) can add,
// dispatch and remove, its events targeted at the instance; an object that
// only inherits EventTarget.prototype is not an EventTarget, as on the web.
(function () {
    class Sub extends EventTarget {}
    var sub = new Sub();
    var heard = 0, target = null;
    var fn = function (e) { heard++; target = e.target; };
    assert(sub.dispatchEvent(new Event('x')) === true, 'dispatch with no listeners');
    sub.removeEventListener('x', fn);
    sub.addEventListener('x', fn);
    sub.dispatchEvent(new Event('x'));
    sub.removeEventListener('x', fn);
    sub.dispatchEvent(new Event('x'));
    assertEqual(heard, 1, 'a subclass instance hears once');
    assert(target === sub, 'the event targets the subclass instance');

    var bare = Object.create(EventTarget.prototype);
    var threw = false;
    try { bare.addEventListener('x', fn); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'a bare object inheriting the prototype is refused');
})();
