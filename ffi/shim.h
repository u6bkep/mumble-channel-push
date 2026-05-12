#ifndef MCP_SHIM_H
#define MCP_SHIM_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct McpCommunicator McpCommunicator;

typedef enum McpStatus {
    MCP_OK = 0,
    MCP_ERR_GENERIC = 1,
    MCP_ERR_INVALID_SECRET = 2,
    MCP_ERR_NOT_INITIALIZED = 3,
    MCP_ERR_NOT_FOUND = 4,
    MCP_ERR_CONNECTION = 5,
} McpStatus;

typedef struct McpChannel {
    int32_t id;
    int32_t parent;       /* -1 for root */
    int32_t position;     /* sort key within a parent; ties broken by name */
    const char* name;     /* borrowed from owning list */
} McpChannel;

typedef struct McpUser {
    int32_t session;
    int32_t userid;
    int32_t channel;
    int32_t onlinesecs;
    uint8_t mute;
    uint8_t deaf;
    uint8_t suppress;
    uint8_t self_mute;
    uint8_t self_deaf;
    const char* name;
} McpUser;

typedef struct McpChannelList {
    McpChannel* items;
    size_t count;
    void* _opaque;
} McpChannelList;

typedef struct McpUserList {
    McpUser* items;
    size_t count;
    void* _opaque;
} McpUserList;

typedef struct McpServerIdList {
    int32_t* items;
    size_t count;
    void* _opaque;
} McpServerIdList;

/* Callback vtable. Calls arrive on Ice dispatch threads, so the Rust impl
 * must tolerate concurrent invocation. user_data is whatever pointer was
 * passed to mcp_register_callbacks. */
typedef struct McpCallbacks {
    void (*on_user_connected)(void* user_data, const McpUser* state);
    void (*on_user_disconnected)(void* user_data, const McpUser* state);
    void (*on_user_state_changed)(void* user_data, const McpUser* state);
    void (*on_channel_created)(void* user_data, const McpChannel* state);
    void (*on_channel_removed)(void* user_data, const McpChannel* state);
    void (*on_channel_state_changed)(void* user_data, const McpChannel* state);
} McpCallbacks;

/* Lifecycle. callback_endpoint_host is the host Murmur should connect back to
 * for callbacks (typically the address of *this* process from Murmur's view). */
McpStatus mcp_init(const char* host,
                   int32_t port,
                   const char* secret,
                   const char* callback_endpoint_host,
                   McpCommunicator** out);
void mcp_destroy(McpCommunicator* comm);

/* Returns the last error message produced on the calling thread.
 * Pointer is valid until the next mcp_* call on the same thread. */
const char* mcp_last_error(void);

/* Outbound queries. */
McpStatus mcp_get_booted_servers(McpCommunicator* comm, McpServerIdList* out);
void mcp_free_server_ids(McpServerIdList* list);

McpStatus mcp_get_channels(McpCommunicator* comm, int32_t server_id, McpChannelList* out);
void mcp_free_channels(McpChannelList* list);

McpStatus mcp_get_users(McpCommunicator* comm, int32_t server_id, McpUserList* out);
void mcp_free_users(McpUserList* list);

McpStatus mcp_get_conf(McpCommunicator* comm, int32_t server_id, const char* key, char** out_value);
void mcp_free_string(char* s);

McpStatus mcp_get_version(McpCommunicator* comm, char** out_value);

/* Register a ServerCallback against the given booted server. Calls
 * Server.addCallback under the hood. user_data is opaque to the shim and
 * passed back into every callback. */
McpStatus mcp_register_callbacks(McpCommunicator* comm,
                                 int32_t server_id,
                                 const McpCallbacks* vtable,
                                 void* user_data);

#ifdef __cplusplus
}
#endif

#endif
