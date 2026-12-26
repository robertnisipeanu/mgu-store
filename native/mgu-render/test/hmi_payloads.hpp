#pragma once
#include <cstdint>
#include <string>
#include <vector>

static void u32(std::vector<uint8_t> &b, uint32_t v)
{
    for (int i = 3; i >= 0; i--)
        b.push_back((uint8_t)(v >> (i * 8)));
}
static void utf8d(std::vector<uint8_t> &b, const std::string &s)
{
    u32(b, (uint32_t)s.size() + 4);
    b.insert(b.end(), {0xef, 0xbb, 0xbf});
    b.insert(b.end(), s.begin(), s.end());
    b.push_back(0);
}
/* applicationStack: { ROOT_APP: ids } or {} */
static std::vector<uint8_t> stack_payload(const std::vector<uint32_t> &ids)
{
    std::vector<uint8_t> entries, b;
    if (!ids.empty()) {
        utf8d(entries, "ROOT_APP");
        u32(entries, (uint32_t)ids.size() * 4);
        for (uint32_t id : ids)
            u32(entries, id);
    }
    u32(b, (uint32_t)entries.size());
    b.insert(b.end(), entries.begin(), entries.end());
    return b;
}
/* notify: eventType, sourceId, { 0: booleanValue } */
static std::vector<uint8_t> notify_payload(uint32_t type, uint32_t source, uint8_t value)
{
    std::vector<uint8_t> b;
    u32(b, type);
    u32(b, source);
    u32(b, 13);
    u32(b, 0);
    u32(b, 1);
    u32(b, 5);   /* booleanValue is union member 5 */
    b.push_back(value);
    return b;
}
