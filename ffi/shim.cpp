// C++ shim turning the slice2cpp output into the C ABI declared in shim.h.
//
// Built against the Ice C++11 mapping (libIce++11), where proxies are
// std::shared_ptr<...> handles and structs are plain values.

#include "shim.h"

#include <Ice/Ice.h>
#include "MumbleServer_v1_5_735.h"

#include <atomic>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace {

thread_local std::string g_last_error;

void set_error(const std::string& msg) { g_last_error = msg; }

template <typename Fn>
McpStatus guarded(Fn fn) {
    try {
        return fn();
    } catch (const MumbleServer::InvalidSecretException&) {
        set_error("InvalidSecretException");
        return MCP_ERR_INVALID_SECRET;
    } catch (const Ice::ConnectionRefusedException& e) {
        set_error(e.what());
        return MCP_ERR_CONNECTION;
    } catch (const Ice::Exception& e) {
        set_error(e.what());
        return MCP_ERR_GENERIC;
    } catch (const std::exception& e) {
        set_error(e.what());
        return MCP_ERR_GENERIC;
    } catch (...) {
        set_error("unknown C++ exception");
        return MCP_ERR_GENERIC;
    }
}

// Convert a slice User struct into an McpUser. Caller must keep `name_buf` alive.
void fill_user(McpUser& out, const MumbleServer::User& u, std::string& name_buf) {
    name_buf = u.name;
    out.session     = u.session;
    out.userid      = u.userid;
    out.channel     = u.channel;
    out.onlinesecs  = u.onlinesecs;
    out.mute        = u.mute      ? 1 : 0;
    out.deaf        = u.deaf      ? 1 : 0;
    out.suppress    = u.suppress  ? 1 : 0;
    out.self_mute   = u.selfMute  ? 1 : 0;
    out.self_deaf   = u.selfDeaf  ? 1 : 0;
    out.name        = name_buf.c_str();
}

void fill_channel(McpChannel& out, const MumbleServer::Channel& c, std::string& name_buf) {
    name_buf  = c.name;
    out.id       = c.id;
    out.parent   = c.parent;
    out.position = c.position;
    out.name     = name_buf.c_str();
}

struct ChannelListImpl {
    std::vector<std::string> names;
    std::vector<McpChannel>  items;
};

struct UserListImpl {
    std::vector<std::string> names;
    std::vector<McpUser>     items;
};

struct ServerIdListImpl {
    std::vector<int32_t> ids;
};

// C++ servant subclass that forwards every ServerCallback method to the C vtable.
class ServerCallbackImpl : public MumbleServer::ServerCallback {
public:
    ServerCallbackImpl(McpCallbacks vtable, void* user_data)
        : vtable_(vtable), user_data_(user_data) {}

    void userConnected(MumbleServer::User state, const Ice::Current&) override {
        if (!vtable_.on_user_connected) return;
        std::string buf;
        McpUser u; fill_user(u, state, buf);
        vtable_.on_user_connected(user_data_, &u);
    }
    void userDisconnected(MumbleServer::User state, const Ice::Current&) override {
        if (!vtable_.on_user_disconnected) return;
        std::string buf;
        McpUser u; fill_user(u, state, buf);
        vtable_.on_user_disconnected(user_data_, &u);
    }
    void userStateChanged(MumbleServer::User state, const Ice::Current&) override {
        if (!vtable_.on_user_state_changed) return;
        std::string buf;
        McpUser u; fill_user(u, state, buf);
        vtable_.on_user_state_changed(user_data_, &u);
    }
    void userTextMessage(MumbleServer::User, MumbleServer::TextMessage, const Ice::Current&) override {
        // Not currently exposed; channel_push.py only logs these.
    }
    void channelCreated(MumbleServer::Channel state, const Ice::Current&) override {
        if (!vtable_.on_channel_created) return;
        std::string buf;
        McpChannel c; fill_channel(c, state, buf);
        vtable_.on_channel_created(user_data_, &c);
    }
    void channelRemoved(MumbleServer::Channel state, const Ice::Current&) override {
        if (!vtable_.on_channel_removed) return;
        std::string buf;
        McpChannel c; fill_channel(c, state, buf);
        vtable_.on_channel_removed(user_data_, &c);
    }
    void channelStateChanged(MumbleServer::Channel state, const Ice::Current&) override {
        if (!vtable_.on_channel_state_changed) return;
        std::string buf;
        McpChannel c; fill_channel(c, state, buf);
        vtable_.on_channel_state_changed(user_data_, &c);
    }

private:
    McpCallbacks vtable_;
    void*        user_data_;
};

} // namespace

struct McpCommunicator {
    std::shared_ptr<Ice::Communicator>                 ice;
    std::shared_ptr<MumbleServer::MetaPrx>             meta;
    std::map<int32_t, std::shared_ptr<MumbleServer::ServerPrx>> servers;
    std::vector<std::shared_ptr<Ice::ObjectAdapter>>   adapters;
    std::vector<std::shared_ptr<ServerCallbackImpl>>   callbacks;
    std::string                                        callback_host;
    std::mutex                                         mutex;
};

extern "C" const char* mcp_last_error(void) {
    return g_last_error.c_str();
}

extern "C" McpStatus mcp_init(const char* host,
                              int32_t port,
                              const char* secret,
                              const char* callback_endpoint_host,
                              McpCommunicator** out) {
    if (!host || !out) {
        set_error("null pointer arg to mcp_init");
        return MCP_ERR_GENERIC;
    }
    auto comm = std::make_unique<McpCommunicator>();
    auto result = guarded([&]() -> McpStatus {
        Ice::PropertiesPtr props = Ice::createProperties();
        props->setProperty("Ice.ImplicitContext", "Shared");
        props->setProperty("Ice.MessageSizeMax", "65535");

        Ice::InitializationData id;
        id.properties = props;
        comm->ice = Ice::initialize(id);
        if (secret && *secret) {
            comm->ice->getImplicitContext()->put("secret", secret);
        }
        comm->callback_host = callback_endpoint_host ? callback_endpoint_host : "localhost";

        std::string proxy_str = "Meta -e 1.0:tcp -h " + std::string(host) +
                                " -p " + std::to_string(port);
        auto base = comm->ice->stringToProxy(proxy_str);
        base->ice_ping();
        comm->meta = Ice::checkedCast<MumbleServer::MetaPrx>(base);
        if (!comm->meta) {
            set_error("checkedCast<MetaPrx> returned null");
            return MCP_ERR_CONNECTION;
        }

        // Cache booted server proxies indexed by id.
        auto booted = comm->meta->getBootedServers();
        for (auto& s : booted) {
            comm->servers[s->id()] = s;
        }
        return MCP_OK;
    });

    if (result == MCP_OK) {
        *out = comm.release();
    } else if (comm->ice) {
        // Ensure Ice runtime is released cleanly on failed init.
        try { comm->ice->destroy(); } catch (...) {}
    }
    return result;
}

extern "C" void mcp_destroy(McpCommunicator* comm) {
    if (!comm) return;
    try {
        for (auto& a : comm->adapters) {
            try { a->deactivate(); } catch (...) {}
        }
        if (comm->ice) {
            try { comm->ice->destroy(); } catch (...) {}
        }
    } catch (...) {}
    delete comm;
}

extern "C" McpStatus mcp_get_version(McpCommunicator* comm, char** out_value) {
    if (!comm || !out_value) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        int major, minor, patch;
        std::string text;
        comm->meta->getVersion(major, minor, patch, text);
        std::string v = std::to_string(major) + "." +
                        std::to_string(minor) + "." +
                        std::to_string(patch);
        if (!text.empty()) v += " (" + text + ")";
        *out_value = strdup(v.c_str());
        return MCP_OK;
    });
}

extern "C" McpStatus mcp_get_booted_servers(McpCommunicator* comm, McpServerIdList* out) {
    if (!comm || !out) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        auto impl = std::make_unique<ServerIdListImpl>();
        // Use cached proxies; they were populated in mcp_init.
        impl->ids.reserve(comm->servers.size());
        for (auto& kv : comm->servers) {
            impl->ids.push_back(kv.first);
        }
        out->items  = impl->ids.data();
        out->count  = impl->ids.size();
        out->_opaque = impl.release();
        return MCP_OK;
    });
}

extern "C" void mcp_free_server_ids(McpServerIdList* list) {
    if (!list || !list->_opaque) return;
    delete static_cast<ServerIdListImpl*>(list->_opaque);
    list->_opaque = nullptr;
    list->items   = nullptr;
    list->count   = 0;
}

extern "C" McpStatus mcp_get_channels(McpCommunicator* comm, int32_t server_id, McpChannelList* out) {
    if (!comm || !out) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        auto it = comm->servers.find(server_id);
        if (it == comm->servers.end()) {
            set_error("server not found");
            return MCP_ERR_NOT_FOUND;
        }
        auto map = it->second->getChannels();
        auto impl = std::make_unique<ChannelListImpl>();
        impl->names.reserve(map.size());
        for (auto& kv : map) impl->names.push_back(kv.second.name);
        impl->items.reserve(map.size());
        size_t i = 0;
        for (auto& kv : map) {
            McpChannel c;
            c.id       = kv.second.id;
            c.parent   = kv.second.parent;
            c.position = kv.second.position;
            c.name     = impl->names[i++].c_str();
            impl->items.push_back(c);
        }
        out->items   = impl->items.data();
        out->count   = impl->items.size();
        out->_opaque = impl.release();
        return MCP_OK;
    });
}

extern "C" void mcp_free_channels(McpChannelList* list) {
    if (!list || !list->_opaque) return;
    delete static_cast<ChannelListImpl*>(list->_opaque);
    list->_opaque = nullptr;
    list->items   = nullptr;
    list->count   = 0;
}

extern "C" McpStatus mcp_get_users(McpCommunicator* comm, int32_t server_id, McpUserList* out) {
    if (!comm || !out) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        auto it = comm->servers.find(server_id);
        if (it == comm->servers.end()) {
            set_error("server not found");
            return MCP_ERR_NOT_FOUND;
        }
        auto map = it->second->getUsers();
        auto impl = std::make_unique<UserListImpl>();
        impl->names.reserve(map.size());
        for (auto& kv : map) impl->names.push_back(kv.second.name);
        impl->items.reserve(map.size());
        size_t i = 0;
        for (auto& kv : map) {
            McpUser u;
            std::string discard; // fill_user writes into name_buf — we want the stable one.
            const auto& src = kv.second;
            u.session    = src.session;
            u.userid     = src.userid;
            u.channel    = src.channel;
            u.onlinesecs = src.onlinesecs;
            u.mute       = src.mute     ? 1 : 0;
            u.deaf       = src.deaf     ? 1 : 0;
            u.suppress   = src.suppress ? 1 : 0;
            u.self_mute  = src.selfMute ? 1 : 0;
            u.self_deaf  = src.selfDeaf ? 1 : 0;
            u.name       = impl->names[i++].c_str();
            impl->items.push_back(u);
        }
        out->items   = impl->items.data();
        out->count   = impl->items.size();
        out->_opaque = impl.release();
        return MCP_OK;
    });
}

extern "C" void mcp_free_users(McpUserList* list) {
    if (!list || !list->_opaque) return;
    delete static_cast<UserListImpl*>(list->_opaque);
    list->_opaque = nullptr;
    list->items   = nullptr;
    list->count   = 0;
}

extern "C" McpStatus mcp_get_conf(McpCommunicator* comm, int32_t server_id, const char* key, char** out_value) {
    if (!comm || !key || !out_value) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        auto it = comm->servers.find(server_id);
        if (it == comm->servers.end()) {
            set_error("server not found");
            return MCP_ERR_NOT_FOUND;
        }
        auto v = it->second->getConf(key);
        *out_value = strdup(v.c_str());
        return MCP_OK;
    });
}

extern "C" void mcp_free_string(char* s) {
    if (s) free(s);
}

extern "C" McpStatus mcp_register_callbacks(McpCommunicator* comm,
                                            int32_t server_id,
                                            const McpCallbacks* vtable,
                                            void* user_data) {
    if (!comm || !vtable) return MCP_ERR_GENERIC;
    return guarded([&]() -> McpStatus {
        auto it = comm->servers.find(server_id);
        if (it == comm->servers.end()) {
            set_error("server not found");
            return MCP_ERR_NOT_FOUND;
        }

        std::lock_guard<std::mutex> lock(comm->mutex);

        std::string adapter_name = "Callback.Client." + std::to_string(server_id);
        std::string endpoint     = "tcp -h " + comm->callback_host;
        auto adapter = comm->ice->createObjectAdapterWithEndpoints(adapter_name, endpoint);
        adapter->activate();

        auto servant = std::make_shared<ServerCallbackImpl>(*vtable, user_data);
        Ice::Identity id = Ice::stringToIdentity("callback-" + std::to_string(server_id));
        auto base = adapter->add(servant, id);
        auto cb_prx = Ice::uncheckedCast<MumbleServer::ServerCallbackPrx>(base);
        it->second->addCallback(cb_prx);

        comm->adapters.push_back(adapter);
        comm->callbacks.push_back(servant);
        return MCP_OK;
    });
}
