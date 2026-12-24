package io.rollgate;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.logging.Logger;

/**
 * Encodes the user for the X-User-Context header, the way email and attributes reach the API.
 */
final class UserContextHeader {
    static final String NAME = "X-User-Context";
    /** Proxies in front of the API refuse header lines over 8 KiB with a 400, failing the whole request. */
    static final int MAX_LENGTH = 7000;

    private static final Logger LOG = Logger.getLogger(UserContextHeader.class.getName());

    private UserContextHeader() {
    }

    /**
     * @return null when the user_id parameter is enough, or is all that can be sent
     */
    static String encode(UserContext user, ObjectMapper mapper) {
        if (user == null) {
            return null;
        }
        boolean hasEmail = user.getEmail() != null && !user.getEmail().isEmpty();
        if (!hasEmail && user.getAttributes().isEmpty()) {
            return null;
        }
        Map<String, Object> context = new LinkedHashMap<>();
        context.put("id", user.getId());
        if (hasEmail) {
            context.put("email", user.getEmail());
        }
        if (!user.getAttributes().isEmpty()) {
            context.put("attributes", user.getAttributes());
        }
        String header;
        try {
            header = Base64.getEncoder().encodeToString(mapper.writeValueAsBytes(context));
        } catch (JsonProcessingException e) {
            LOG.warning("User attributes not sent, only the user ID is: " + e.getOriginalMessage());
            return null;
        }
        if (header.length() > MAX_LENGTH) {
            LOG.warning("User attributes not sent, only the user ID is: " + header.length()
                + " characters once encoded, the limit is " + MAX_LENGTH);
            return null;
        }
        return header;
    }
}
