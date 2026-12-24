package com.farid.harnessagent

import org.junit.Assert.*
import org.junit.Test

class LaneLogicTest {
    @Test fun validUrls() {
        assertTrue(LaneLogic.isValidBaseUrl("https://api.groq.com/openai/v1"))
        assertFalse(LaneLogic.isValidBaseUrl("http://api.groq.com/v1"))
        assertFalse(LaneLogic.isValidBaseUrl("https://127.0.0.1/v1"))
        assertFalse(LaneLogic.isValidBaseUrl("https://localhost/v1"))
        assertFalse(LaneLogic.isValidBaseUrl(""))
    }

    @Test fun mask() {
        assertEquals("****wxyz", LaneLogic.maskKey("sk-abcdefwxyz"))
        assertEquals("****", LaneLogic.maskKey("ab"))
    }

    @Test fun activeSortsAndSkipsCooldown() {
        val lanes = listOf(
            Lane("1", "a", "https://a.com/v1", "m", 2, true),
            Lane("2", "b", "https://b.com/v1", "m", 1, true),
            Lane("3", "c", "https://c.com/v1", "m", 0, true, cooldownUntil = 9999),
            Lane("4", "d", "https://d.com/v1", "m", 0, false),
        )
        assertEquals(listOf("2", "1"), LaneLogic.activeLanes(lanes, 100).map { it.id })
    }

    @Test fun errorsBn() {
        assertTrue(LaneLogic.errorBn(429).contains("রেট"))
        assertTrue(LaneLogic.errorBn(401).contains("key"))
    }
}
