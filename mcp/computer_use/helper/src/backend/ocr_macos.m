#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <Vision/Vision.h>
#import <ImageIO/ImageIO.h>
#import <stdlib.h>
#import <string.h>

int aap_macos_frontmost_pid(void) {
    @autoreleasepool {
        return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    }
}

char *aap_macos_ocr_image_file(const char *image_path, int max_items) {
    if (image_path == NULL) return NULL;
    @autoreleasepool {
        NSString *path = [NSString stringWithUTF8String:image_path];
        if (path == nil) return NULL;
        NSURL *url = [NSURL fileURLWithPath:path];
        CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
        if (src == NULL) return NULL;
        CGImageRef cgImg = CGImageSourceCreateImageAtIndex(src, 0, NULL);
        CFRelease(src);
        if (cgImg == NULL) return NULL;

        NSMutableArray *items = [NSMutableArray array];
        VNRecognizeTextRequest *req = [[VNRecognizeTextRequest alloc] initWithCompletionHandler:nil];
        req.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        req.usesLanguageCorrection = YES;
        req.recognitionLanguages = @[@"zh-Hans", @"en-US"];

        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:cgImg options:@{}];
        NSError *err = nil;
        BOOL ok = [handler performRequests:@[req] error:&err];
        CGImageRelease(cgImg);

        if (!ok || err != nil) {
            return strdup("[]");
        }

        int limit = max_items > 0 ? max_items : 150;
        for (VNRecognizedTextObservation *obs in req.results) {
            if ((int)items.count >= limit) break;
            NSArray<VNRecognizedText *> *cands = [obs topCandidates:1];
            if (cands.count == 0) continue;
            VNRecognizedText *cand = [cands firstObject];
            NSString *fullText = [cand.string stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
            if (fullText.length == 0) continue;

            // Split whitespace-separated short tokens (e.g. "概览 分析") OR adjacent short numeric labels (e.g. "7天30天" / "7d30d")
            // into individual bounding boxes via boundingBoxForRange so adjacent tabs/buttons get exact centers.
            NSMutableArray<NSValue *> *tokenRanges = [NSMutableArray array];
            NSArray<NSString *> *parts = [cand.string componentsSeparatedByCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            NSMutableArray<NSString *> *nonEmpty = [NSMutableArray array];
            for (NSString *p in parts) {
                if (p.length > 0) [nonEmpty addObject:p];
            }

            if (nonEmpty.count >= 2 && nonEmpty.count <= 4 && fullText.length <= 24) {
                NSUInteger searchLoc = 0;
                for (NSString *tok in nonEmpty) {
                    NSRange range = [cand.string rangeOfString:tok options:0 range:NSMakeRange(searchLoc, cand.string.length - searchLoc)];
                    if (range.location != NSNotFound) {
                        [tokenRanges addObject:[NSValue valueWithRange:range]];
                        searchLoc = NSMaxRange(range);
                    }
                }
            } else if (nonEmpty.count == 1 && fullText.length >= 4 && fullText.length <= 16) {
                NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:@"\\d+[^\\d\\s]{1,4}" options:0 error:nil];
                NSArray<NSTextCheckingResult *> *matches = [re matchesInString:cand.string options:0 range:NSMakeRange(0, cand.string.length)];
                if (matches.count >= 2 && matches.count <= 4) {
                    for (NSTextCheckingResult *m in matches) {
                        [tokenRanges addObject:[NSValue valueWithRange:m.range]];
                    }
                }
            }

            if (tokenRanges.count >= 2) {
                for (NSValue *rv in tokenRanges) {
                    if ((int)items.count >= limit) break;
                    NSRange range = [rv rangeValue];
                    NSString *tok = [cand.string substringWithRange:range];
                    NSError *boxErr = nil;
                    VNRectangleObservation *rectObs = [cand boundingBoxForRange:range error:&boxErr];
                    if (rectObs == nil || boxErr != nil) continue;
                    CGRect box = rectObs.boundingBox;
                    double nx = box.origin.x;
                    double ny = 1.0 - (box.origin.y + box.size.height);
                    [items addObject:@{
                        @"text": tok,
                        @"x": @(nx),
                        @"y": @(ny),
                        @"w": @(box.size.width),
                        @"h": @(box.size.height)
                    }];
                }
                continue;
            }

            CGRect box = obs.boundingBox;
            double nx = box.origin.x;
            double ny = 1.0 - (box.origin.y + box.size.height);
            [items addObject:@{
                @"text": fullText,
                @"x": @(nx),
                @"y": @(ny),
                @"w": @(box.size.width),
                @"h": @(box.size.height)
            }];
        }

        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:items options:0 error:&err];
        if (jsonData == nil || err != nil) {
            return strdup("[]");
        }
        NSString *jsonStr = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
        if (jsonStr == nil) return strdup("[]");
        return strdup([jsonStr UTF8String]);
    }
}

void aap_macos_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
