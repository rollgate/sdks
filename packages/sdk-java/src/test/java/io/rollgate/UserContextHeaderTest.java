package io.rollgate;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.junit.jupiter.api.Assertions.*;

class UserContextHeaderTest {
    private final ObjectMapper mapper = new ObjectMapper();

    private static String repeat(int n) {
        char[] c = new char[n];
        Arrays.fill(c, 'x');
        return new String(c);
    }

    @Test
    void idAloneNeedsNoHeader() {
        assertNull(UserContextHeader.encode(null, mapper));
        assertNull(UserContextHeader.encode(UserContext.builder("u").build(), mapper));
        assertNull(UserContextHeader.encode(UserContext.builder("u").email("").build(), mapper));
    }

    @Test
    void carriesEmailAndAttributesAsUtf8Json() throws Exception {
        String header = UserContextHeader.encode(UserContext.builder("u").email("a@b.c")
            .attribute("city", "Forlì").attribute("n", 1.5).attribute("b", true).build(), mapper);
        JsonNode sent = mapper.readTree(Base64.getDecoder().decode(header));
        assertEquals(mapper.readTree(
            "{\"id\":\"u\",\"email\":\"a@b.c\",\"attributes\":{\"city\":\"Forl\\u00ec\",\"n\":1.5,\"b\":true}}"), sent);
    }

    @Test
    void headerFollowsTheUser() throws Exception {
        List<String> sent = new CopyOnWriteArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/", exchange -> {
            sent.add(String.valueOf(exchange.getRequestHeaders().getFirst(UserContextHeader.NAME)));
            byte[] body = "{\"flags\":{}}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        UserContext user = UserContext.builder("u").attribute("plan", "pro").build();
        try (RollgateClient client = new RollgateClient(new Config("k")
            .setBaseUrl("http://127.0.0.1:" + server.getAddress().getPort()))) {
            client.identify(user);
            client.identify(UserContext.builder("v").build());
            client.identify(user);
            client.reset();
        } finally {
            server.stop(0);
        }
        String header = UserContextHeader.encode(user, mapper);
        assertEquals(Arrays.asList(header, "null", header, "null"), sent);
    }

    @Test
    void whatCannotBeSentIsLeftOut() {
        assertNull(UserContextHeader.encode(UserContext.builder("u").attribute("x", repeat(6000)).build(), mapper));
        assertNull(UserContextHeader.encode(UserContext.builder("u").attribute("x", new Object()).build(), mapper));
    }
}
