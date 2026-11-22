// Objective-C exceptions at the Swift boundary.
//
// AVAudioEngine (and other Objective-C frameworks) report some failures by
// raising an NSException ("required condition is false: ...") instead of
// returning an error. Swift cannot catch one, and one that unwinds through
// Swift frames skips their cleanup: through a Swift concurrency job it
// leaves the runtime's current-executor record pointing at a dead stack
// frame, and the next MainActor.assumeIsolated on that thread reads garbage
// and crashes. AppKit swallows exceptions on the main thread by
// default, so the app does not even stop where the exception was raised.
// Calls that can raise go through NeoCatchException instead.

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// The domain of the NSError NeoCatchException returns; userInfo carries the
/// exception's name (NeoExceptionNameKey) and reason (NSLocalizedDescriptionKey).
extern NSErrorDomain const NeoExceptionErrorDomain;
extern NSString *const NeoExceptionNameKey;

/// Runs `block`; an Objective-C exception it raises is caught and returned as
/// an NSError (nil: the block returned normally).
NSError *_Nullable NeoCatchException(NS_NOESCAPE void (^block)(void));

/// Raises an NSException with this name and reason (tests: an AVAudioEngine
/// assertion stand-in).
void NeoRaiseException(NSString *name, NSString *reason);

NS_ASSUME_NONNULL_END
