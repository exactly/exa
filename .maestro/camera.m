@import AVFoundation;
@import ObjectiveC;

@interface Code : AVMetadataMachineReadableCodeObject
@end

static NSString *scanned;

@implementation Code
- (AVMetadataObjectType)type {
  return AVMetadataObjectTypeQRCode;
}
- (NSString *)stringValue {
  return scanned;
}
- (NSArray<NSDictionary *> *)corners {
  return @[];
}
- (CGRect)bounds {
  return CGRectZero;
}
@end

static void scan(AVCaptureMetadataOutput *output, id<AVCaptureMetadataOutputObjectsDelegate> delegate, dispatch_queue_t queue) {
  __weak AVCaptureMetadataOutput *weakOutput = output;
  __weak id<AVCaptureMetadataOutputObjectsDelegate> weakDelegate = delegate;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 10), queue, ^{
    AVCaptureMetadataOutput *current = weakOutput;
    id<AVCaptureMetadataOutputObjectsDelegate> receiver = weakDelegate;
    if (!current || !receiver) return;
    AVCaptureConnection *connection = current.connections.firstObject;
    [receiver captureOutput:current didOutputMetadataObjects:@[ class_createInstance(Code.class, 0) ] fromConnection:connection];
    scan(current, receiver, queue);
  });
}

__attribute__((constructor)) static void install(void) {
  NSString *path = NSProcessInfo.processInfo.environment[@"CAMERA"];
  scanned = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
  Method transform = class_getInstanceMethod(AVCaptureVideoPreviewLayer.class, @selector(transformedMetadataObjectForMetadataObject:));
  method_setImplementation(transform, imp_implementationWithBlock(^(id layer, AVMetadataObject *object) {
    return object;
  }));
  Method listen = class_getInstanceMethod(AVCaptureMetadataOutput.class, @selector(setMetadataObjectsDelegate:queue:));
  void (*original)(id, SEL, id, dispatch_queue_t) = (void *)method_getImplementation(listen);
  method_setImplementation(listen, imp_implementationWithBlock(^(AVCaptureMetadataOutput *output, id delegate, dispatch_queue_t queue) {
    original(output, @selector(setMetadataObjectsDelegate:queue:), delegate, queue);
    if (delegate) scan(output, delegate, queue);
  }));
}
