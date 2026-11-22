#import "NeoObjC.h"

NSErrorDomain const NeoExceptionErrorDomain = @"org.thenets.neo.exception";
NSString *const NeoExceptionNameKey = @"NeoExceptionName";

NSError *_Nullable NeoCatchException(NS_NOESCAPE void (^block)(void)) {
    @try {
        block();
        return nil;
    } @catch (NSException *e) {
        return [NSError errorWithDomain:NeoExceptionErrorDomain
                                   code:1
                               userInfo:@{
                                   NeoExceptionNameKey: e.name ?: @"",
                                   NSLocalizedDescriptionKey: e.reason ?: e.name ?: @"Objective-C exception",
                               }];
    } @catch (id other) {
        return [NSError errorWithDomain:NeoExceptionErrorDomain
                                   code:2
                               userInfo:@{NSLocalizedDescriptionKey: [other description] ?: @"Objective-C exception"}];
    }
}

void NeoRaiseException(NSString *name, NSString *reason) {
    @throw [NSException exceptionWithName:name reason:reason userInfo:nil];
}
