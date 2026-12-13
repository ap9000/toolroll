// Use the SDK's actual layouts and availability declarations. Nothing here reads
// stream data. In particular, an audit token never comes from a wire message.
#include <Security/Security.h>
#include <Security/AuthSession.h>
#include <bsm/libbsm.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/ucred.h>
#include <string.h>

static int option(int fd, int name, void *out, socklen_t size) {
    socklen_t n = size;
    return getsockopt(fd, SOL_LOCAL, name, out, &n) == 0 && n == size;
}

int cu_credentials(int fd, int32_t *pid, uint32_t *uid, uint32_t *session,
                   uint32_t *local_session, uint32_t token_words[8]) {
    struct xucred cred;
    audit_token_t token;
    _Static_assert(sizeof(token) == 8 * sizeof(uint32_t), "audit token size");
    if (!option(fd, LOCAL_PEERPID, pid, sizeof(*pid)) ||
        !option(fd, LOCAL_PEERCRED, &cred, sizeof(cred)) || cred.cr_version != XUCRED_VERSION ||
        !option(fd, LOCAL_PEERTOKEN, &token, sizeof(token)) ||
        audit_token_to_pid(token) != *pid || audit_token_to_euid(token) != cred.cr_uid ||
        SessionGetInfo(callerSecuritySession, local_session, NULL) != errSecSuccess)
        return 0;
    *uid = cred.cr_uid;
    *session = audit_token_to_asid(token);
    memcpy(token_words, &token, sizeof(token));
    return 1;
}

static SecRequirementRef compile_requirement(const char *text) {
    CFStringRef source = CFStringCreateWithCString(NULL, text, kCFStringEncodingASCII);
    if (!source) return NULL;
    SecRequirementRef requirement = NULL;
    OSStatus status = SecRequirementCreateWithString(source, kSecCSDefaultFlags, &requirement);
    CFRelease(source);
    return status == errSecSuccess ? requirement : NULL;
}

int cu_requirement_valid(const char *text) {
    SecRequirementRef requirement = compile_requirement(text);
    if (!requirement) return 0;
    CFRelease(requirement);
    return 1;
}

static int string_field(CFDictionaryRef info, CFStringRef key, char *out, CFIndex length) {
    CFStringRef value = CFDictionaryGetValue(info, key);
    return value && CFGetTypeID(value) == CFStringGetTypeID() &&
        CFStringGetCString(value, out, length, kCFStringEncodingASCII) &&
        CFStringGetLength(value) == (CFIndex)strlen(out);
}

// 0 = unverifiable, 1 = unsigned/ad hoc, 2 = signed but requirement failed,
// 3 = valid. Only the last case can establish an identity.
int cu_signing(const uint32_t token_words[8], const char *text,
               char team[64], char identifier[256], unsigned char hash[20]) {
    int result = 0;
    SecCodeRef guest = NULL;
    CFDictionaryRef info = NULL;
    SecRequirementRef requirement = compile_requirement(text);
    CFDataRef token = CFDataCreate(NULL, (const UInt8 *)token_words, sizeof(audit_token_t));
    CFMutableDictionaryRef attributes = CFDictionaryCreateMutable(NULL, 0,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (!requirement || !token || !attributes) goto cleanup;
    // Select the dynamic guest by audit token (includes PID and pidversion).
    CFDictionarySetValue(attributes, kSecGuestAttributeAudit, token);
    OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &guest);
    if (status == errSecCSUnsigned) result = 1;
    if (status != errSecSuccess || !guest) goto cleanup;
    status = SecCodeCheckValidity(guest, kSecCSDefaultFlags, requirement);
    if (status == errSecCSUnsigned) {
        result = 1;
        goto cleanup;
    }
    if (SecCodeCopySigningInformation((SecStaticCodeRef)guest, kSecCSSigningInformation, &info)
        != errSecSuccess || !info) goto cleanup;
    CFNumberRef flags = CFDictionaryGetValue(info, kSecCodeInfoFlags);
    int32_t bits;
    if (!flags || CFGetTypeID(flags) != CFNumberGetTypeID() ||
        !CFNumberGetValue(flags, kCFNumberSInt32Type, &bits)) goto cleanup;
    if (bits & kSecCodeSignatureAdhoc) {
        result = 1;
        goto cleanup;
    }
    CFDataRef digest = CFDictionaryGetValue(info, kSecCodeInfoUnique);
    if (!string_field(info, kSecCodeInfoTeamIdentifier, team, 64) ||
        !string_field(info, kSecCodeInfoIdentifier, identifier, 256) ||
        !digest || CFGetTypeID(digest) != CFDataGetTypeID() || CFDataGetLength(digest) != 20)
        goto cleanup;
    CFDataGetBytes(digest, CFRangeMake(0, 20), hash);
    result = status == errSecSuccess && (bits & kSecCodeSignatureRuntime) ? 3 : 2;
cleanup:
    if (info) CFRelease(info);
    if (guest) CFRelease(guest);
    if (attributes) CFRelease(attributes);
    if (token) CFRelease(token);
    if (requirement) CFRelease(requirement);
    return result;
}
